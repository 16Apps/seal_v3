const axios = require('axios');

const Item = require('../models/item');
const Conta = require('../models/conta');
const TrackingFluxo = require('../models/trackingfluxo');

const SEPIOO_SUBSCRIPTION_KEY = 'af737391526e49e8adb171ba54f57b06';
const SEPIOO_OBJECT_BASE =
    'https://api.sepioo.com/v2.0/industry_seal_eu/sealbrengenharia/objects';

function strId(v) {
    if (v == null || v === '') return '';
    if (typeof v === 'object' && v._id != null) return String(v._id).trim();
    return String(v).trim();
}

function fluxoAtivo(f) {
    if (!f) return false;
    const a = f.ativo;
    return a === 1 || a === '1' || a === true;
}

function ordenarEtapas(fluxo) {
    const etapas = Array.isArray(fluxo && fluxo.etapas) ? fluxo.etapas.slice() : [];
    etapas.sort(function (a, b) {
        const na = Number(a.etapa_numero) || 0;
        const nb = Number(b.etapa_numero) || 0;
        return na - nb || String(a.etapa_descricao || '').localeCompare(String(b.etapa_descricao || ''));
    });
    return etapas;
}

/** Mesmo critério do rastreamento: níveis definidos na etapa devem bater. */
function locNaEtapa(loc, etapa) {
    if (!loc || !etapa) return false;
    const niveis = ['id_nivel_loc1', 'id_nivel_loc2', 'id_nivel_loc3', 'id_nivel_loc4'];
    let definiu = false;
    for (let i = 0; i < niveis.length; i++) {
        const esperado = strId(etapa[niveis[i]]);
        if (!esperado) continue;
        definiu = true;
        if (strId(loc[niveis[i]]) !== esperado) return false;
    }
    return definiu;
}

function vinculoSemSequence(v) {
    return !!(v && v.id_mac && !String(v.descricao || '').trim());
}

function parseData(v) {
    if (!v && v !== 0) return null;
    const d = v instanceof Date ? v : new Date(v);
    return isNaN(d.getTime()) ? null : d;
}

/** True se não há sequence_em ou se já passou intervalPdi minutos. */
function sequenceExpirada(sequenceEm, intervalPdiMin) {
    const mins = Math.max(0, Number(intervalPdiMin) || 0);
    if (mins <= 0) return false;
    const em = parseData(sequenceEm);
    if (!em) return true;
    const idadeMin = (Date.now() - em.getTime()) / 60000;
    return idadeMin >= mins;
}

async function resolverIntervalPdi(idConta, opts) {
    if (opts && opts.interval_pdi != null && opts.interval_pdi !== '') {
        const n = Number(opts.interval_pdi);
        if (!isNaN(n) && n >= 0) return n;
    }
    try {
        const conta = await Conta.findById(strId(idConta)).select('interval_pdi').lean();
        const n = Number(conta && conta.interval_pdi);
        return !isNaN(n) && n >= 0 ? n : 30;
    } catch (e) {
        return 30;
    }
}

async function resolverFluxoEPrimeiraEtapa(idConta, idCategoria) {
    const fluxos = await TrackingFluxo.find({ id_conta: strId(idConta) }).lean();
    const ativos = (fluxos || []).filter(fluxoAtivo);
    if (!ativos.length) return null;

    const cat = strId(idCategoria);
    let fluxo = null;
    for (let i = 0; i < ativos.length; i++) {
        const fc = strId(ativos[i].id_categoria);
        if (!fc || fc === cat) {
            fluxo = ativos[i];
            break;
        }
    }
    if (!fluxo) fluxo = ativos[0];

    const etapas = ordenarEtapas(fluxo);
    if (!etapas.length) return null;
    return { fluxo: fluxo, etapa: etapas[0] };
}

async function buscarSequenceSepioo(idMac) {
    const id = String(idMac || '').trim();
    if (!id) return '';
    const response = await axios.get(SEPIOO_OBJECT_BASE + '/' + encodeURIComponent(id), {
        headers: {
            'Content-Type': 'application/json',
            'Ocp-Apim-Subscription-Key': SEPIOO_SUBSCRIPTION_KEY
        },
        timeout: 10000
    });
    return String(
        (response.data && response.data.customFields && response.data.customFields.SEQUENCE) || ''
    ).trim();
}

/**
 * Se o item está na 1ª etapa do fluxo, consulta Sepioo e grava SEQUENCE em vinculos_device.descricao.
 * Se já houver SEQUENCE e sequence_em ainda estiver dentro de conta.interval_pdi, mantém.
 * Se passou interval_pdi (ou não há sequence_em), limpa e busca de novo.
 * Retorna pendente=true quando ainda não há SEQUENCE (para poll).
 */
async function sincronizarSequenceItemNaPrimeiraEtapa(item, loc, opts) {
    opts = opts || {};
    const logTag = opts.logTag || '[sequence-sepioo]';

    if (!item || !item._id) {
        return { ok: false, skipped: true, motivo: 'sem_item' };
    }

    const locRef = loc || {
        id_nivel_loc1: item.id_nivel_loc1,
        id_nivel_loc2: item.id_nivel_loc2,
        id_nivel_loc3: item.id_nivel_loc3,
        id_nivel_loc4: item.id_nivel_loc4
    };

    const resolved = await resolverFluxoEPrimeiraEtapa(item.id_conta, item.id_categoria);
    if (!resolved || !resolved.etapa) {
        return { ok: false, skipped: true, motivo: 'sem_fluxo' };
    }
    if (!locNaEtapa(locRef, resolved.etapa)) {
        return { ok: false, skipped: true, motivo: 'nao_primeira_etapa' };
    }

    const vinculos = Array.isArray(item.vinculos_device) ? item.vinculos_device : [];
    if (!vinculos.length) {
        return { ok: false, skipped: true, motivo: 'sem_pdi' };
    }

    const intervalPdi = await resolverIntervalPdi(item.id_conta, opts);

    let atualizados = 0;
    let limpos = 0;
    let pendente = false;
    const detalhes = [];

    for (let i = 0; i < vinculos.length; i++) {
        const v = vinculos[i];
        if (!v || !v.id_mac) continue;

        let atual = String(v.descricao || '').trim();

        if (atual && !opts.force) {
            if (!sequenceExpirada(v.sequence_em, intervalPdi)) {
                detalhes.push({
                    id_mac: v.id_mac,
                    status: 'ja_tem',
                    sequence: atual,
                    sequence_em: v.sequence_em || null
                });
                continue;
            }

            await Item.updateOne(
                { _id: item._id, 'vinculos_device.id_mac': v.id_mac },
                { $set: { 'vinculos_device.$.descricao': '', 'vinculos_device.$.sequence_em': null } }
            );
            v.descricao = '';
            v.sequence_em = null;
            atual = '';
            limpos++;
            detalhes.push({
                id_mac: v.id_mac,
                status: 'expirado_limpo',
                interval_pdi: intervalPdi
            });
        }

        try {
            const seq = await buscarSequenceSepioo(v.id_mac);
            if (!seq) {
                pendente = true;
                detalhes.push({ id_mac: v.id_mac, status: 'aguardando_sequence' });
                continue;
            }

            const agora = new Date();
            await Item.updateOne(
                { _id: item._id, 'vinculos_device.id_mac': v.id_mac },
                {
                    $set: {
                        'vinculos_device.$.descricao': seq,
                        'vinculos_device.$.sequence_em': agora
                    }
                }
            );
            v.descricao = seq;
            v.sequence_em = agora;
            atualizados++;
            detalhes.push({
                id_mac: v.id_mac,
                status: 'atualizado',
                sequence: seq,
                sequence_em: agora
            });
        } catch (err) {
            pendente = true;
            detalhes.push({
                id_mac: v.id_mac,
                status: 'erro',
                erro: err && err.message ? err.message : String(err)
            });
            console.error(logTag, 'GET Sepioo falhou', v.id_mac, err && err.message);
        }
    }

    if (atualizados > 0 || limpos > 0) {
        console.log(logTag, 'SEQUENCE sync', {
            id_item: item._id,
            atualizados,
            limpos,
            interval_pdi: intervalPdi,
            fluxo: resolved.fluxo && resolved.fluxo.descricao
        });
    }

    return {
        ok: true,
        skipped: false,
        atualizados: atualizados,
        limpos: limpos,
        interval_pdi: intervalPdi,
        pendente: pendente,
        id_fluxo: resolved.fluxo && resolved.fluxo._id,
        detalhes: detalhes
    };
}

/**
 * Itens ainda na 1ª etapa do fluxo, com PDI sem SEQUENCE na descricao.
 */
async function pollPendentesSequencePrimeiraEtapa(opts) {
    opts = opts || {};
    const logTag = opts.logTag || '[sequence-sepioo]';

    const fluxos = await TrackingFluxo.find({}).lean();
    const ativos = (fluxos || []).filter(fluxoAtivo);
    if (!ativos.length) return { ok: true, processados: 0 };

    const filtrosLoc = [];
    ativos.forEach(function (fluxo) {
        const etapas = ordenarEtapas(fluxo);
        if (!etapas.length) return;
        const e0 = etapas[0];
        const filtro = { id_conta: strId(fluxo.id_conta) };
        ['id_nivel_loc1', 'id_nivel_loc2', 'id_nivel_loc3', 'id_nivel_loc4'].forEach(function (n) {
            const v = strId(e0[n]);
            if (v) filtro[n] = v;
        });
        if (strId(fluxo.id_categoria)) filtro.id_categoria = strId(fluxo.id_categoria);
        filtrosLoc.push(filtro);
    });

    if (!filtrosLoc.length) return { ok: true, processados: 0 };

    const itens = await Item.find({
        $or: filtrosLoc,
        'vinculos_device.0': { $exists: true }
    });

    let processados = 0;
    for (let i = 0; i < itens.length; i++) {
        const item = itens[i];
        const precisa = (item.vinculos_device || []).some(vinculoSemSequence);
        if (!precisa) continue;

        try {
            const r = await sincronizarSequenceItemNaPrimeiraEtapa(item, null, {
                logTag: logTag,
                force: false
            });
            if (r && !r.skipped) processados++;
        } catch (err) {
            console.error(logTag, 'poll item', item && item._id, err && err.message);
        }
    }

    return { ok: true, processados: processados, candidatos: itens.length };
}

module.exports = {
    sincronizarSequenceItemNaPrimeiraEtapa,
    pollPendentesSequencePrimeiraEtapa,
    locNaEtapa,
    resolverFluxoEPrimeiraEtapa,
    sequenceExpirada
};
