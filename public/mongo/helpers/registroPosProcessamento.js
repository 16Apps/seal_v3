const moment = require('moment');

const Gateway = require('../models/gateway');
const Registro = require('../models/registro');
const Categoria = require('../models/categoria');
const Posicao = require('../models/posicao');
const Associacao = require('../models/associacao');
const AssociacaoRegistro = require('../models/associacao_reg');

function delay(ms) {
    return new Promise(function (resolve) {
        setTimeout(resolve, ms);
    });
}

function temNivelRegistro(reg) {
    return !!(reg && (
        reg.id_nivel_loc1 || reg.id_nivel_loc2 || reg.id_nivel_loc3 || reg.id_nivel_loc4
    ));
}

function strNivelLoc(v) {
    if (v == null || v === '') return '';
    return String(v);
}

function gatewayDeveChecarPosicaoDestino(gw) {
    if (!gw) return false;
    return Number(gw.posicao_esperada_auto) === 2;
}

async function concluirItemPosicaoChegada(posicao, id_item, tag) {
    const agora = moment().toDate();
    const idItem = id_item ? String(id_item) : '';
    const tagNorm = tag ? String(tag).trim() : '';
    const item = (posicao.itens || []).find(function (i) {
        if (idItem && String(i.id_item || '') === idItem) return true;
        if (tagNorm && String(i.tag || '').trim() === tagNorm) return true;
        return false;
    });
    if (!item) return null;

    item.status_destino = 'concluido';
    item.status_destino_data = agora;

    const total = posicao.itens.length;
    const concluidos = posicao.itens.filter(function (i) { return i.status_destino === 'concluido'; }).length;

    if (concluidos === total) {
        posicao.status = 'concluido';
    } else if (concluidos > 0) {
        posicao.status = 'parcial';
    } else {
        posicao.status = 'aberta';
    }

    posicao.status_data = agora;
    await posicao.save();
    return posicao;
}

function montarFiltroDestinoPosicao(_reg) {
    const loc1 = strNivelLoc(_reg.id_nivel_loc1);
    const loc2 = strNivelLoc(_reg.id_nivel_loc2);
    const loc3 = strNivelLoc(_reg.id_nivel_loc3);
    const loc4 = strNivelLoc(_reg.id_nivel_loc4);

    if (!loc1 && !loc2 && !loc3 && !loc4) return null;

    const filtro = {};

    if (loc4) {
        filtro.id_nivel_loc1_destino = loc1;
        filtro.id_nivel_loc2_destino = loc2;
        filtro.id_nivel_loc3_destino = loc3;
        filtro.id_nivel_loc4_destino = loc4;
    } else if (loc3) {
        filtro.id_nivel_loc1_destino = loc1;
        filtro.id_nivel_loc2_destino = loc2;
        filtro.id_nivel_loc3_destino = loc3;
        filtro.id_nivel_loc4_destino = '';
    } else if (loc2) {
        filtro.id_nivel_loc1_destino = loc1;
        filtro.id_nivel_loc2_destino = loc2;
        filtro.id_nivel_loc3_destino = '';
        filtro.id_nivel_loc4_destino = '';
    } else {
        filtro.id_nivel_loc1_destino = loc1;
        filtro.id_nivel_loc2_destino = '';
        filtro.id_nivel_loc3_destino = '';
        filtro.id_nivel_loc4_destino = '';
    }

    return filtro;
}

/**
 * Atende ordem pendente no destino (aba Destino / status_destino).
 */
async function checkPosicaoEsperadaEntrada(_reg, logTag) {
    if (!_reg) return;

    const tagLog = logTag || '[posicao-entrada]';
    const idConta = strNivelLoc(_reg.id_conta);
    const tagLeitura = String(_reg.tag || '').trim();
    const idItem = _reg.id_item ? String(_reg.id_item) : '';

    if (!idItem && !tagLeitura) return;

    const destino = montarFiltroDestinoPosicao(_reg);
    if (!destino) return;

    const criterioItem = [];
    if (idItem) criterioItem.push({ id_item: idItem });
    if (tagLeitura) criterioItem.push({ tag: tagLeitura });
    if (!criterioItem.length) return;

    const statusDestinoPendente = {
        $or: [
            { status_destino: 'pendente' },
            { status_destino: '' },
            { status_destino: null }
        ]
    };

    const filtroBase = Object.assign({}, destino, {
        itens: {
            $elemMatch: {
                $and: [
                    { $or: criterioItem },
                    statusDestinoPendente
                ]
            }
        },
        status: { $in: ['aberta', 'parcial', 'pendente', 'partida', 'concluido'] }
    });

    if (idConta) filtroBase.id_conta = idConta;

    let posicao = await Posicao.findOne(filtroBase).sort({ createdAt: -1 });

    if (!posicao) {
        const inicio = new Date();
        inicio.setHours(0, 0, 0, 0);
        const fim = new Date();
        fim.setHours(23, 59, 59, 999);
        const filtroComData = Object.assign({}, filtroBase, {
            previsao_chegada_data: { $gte: inicio, $lte: fim }
        });
        posicao = await Posicao.findOne(filtroComData).sort({ createdAt: -1 });
    }

    if (!posicao) {
        console.log(tagLog + ' Nenhuma ordem pendente no destino para tag=' + tagLeitura + ' item=' + idItem);
        return;
    }

    const resultado = await concluirItemPosicaoChegada(posicao, idItem, tagLeitura);
    if (resultado) {
        console.log(tagLog + ' Ordem atendida (destino) tag=' + tagLeitura + ' posicao=' + posicao._id);
    }
}

/**
 * Checagem de ordem no destino (entrada ou permanência), conforme gateway.posicao_esperada_auto = 2.
 */
async function posProcessamentoChegadaPosicao(reg, gateway, logTagOrOpts) {
    if (!reg || !reg._id) return;

    var logTag = '[chegada-posicao]';
    if (typeof logTagOrOpts === 'string') {
        logTag = logTagOrOpts;
    } else if (logTagOrOpts && logTagOrOpts.logTag) {
        logTag = logTagOrOpts.logTag;
    }

    const gw = gateway || await Gateway.findOne({ _id: reg.id_gateway, ativo: 1 }).lean();
    if (!gatewayDeveChecarPosicaoDestino(gw)) return;

    const st = String(reg.status || '');
    if (st !== 'entrada' && st !== 'permanencia') return;
    if (!temNivelRegistro(reg)) return;

    try {
        await checkPosicaoEsperadaEntrada(reg, logTag);
    } catch (err) {
        console.error(logTag + ' erro:', err && err.message ? err.message : err);
    }
}

/**
 * Gera/atualiza 1 ordem por item (independente de associação).
 * Gateway: posicao_esperada_auto = 1.
 * Destino: destino do gateway, senão localização da categoria do item.
 */
async function gerarOrdemPosicaoEsperada(_regBase, gatewayHint, logTag) {
    if (typeof gatewayHint === 'string') {
        logTag = gatewayHint;
        gatewayHint = null;
    }
    const tag = logTag || '[gerar-ordem]';

    if (!_regBase || !_regBase._id) return null;

    let gateway = gatewayHint || null;
    if (!gateway || Number(gateway.posicao_esperada_auto) !== 1) {
        gateway = await Gateway.findOne({
            _id: _regBase.id_gateway,
            ativo: 1,
            posicao_esperada_auto: 1
        }).lean();
    }

    if (!gateway) {
        console.log(tag + ' Gateway não parametrizado para gerar Ordem (posicao_esperada_auto=1)');
        return null;
    }

    const idItem = _regBase.id_item ? String(_regBase.id_item) : '';
    const tagLeitura = String(_regBase.tag || '').trim();
    if (!idItem && !tagLeitura) {
        console.log(tag + ' Registro sem id_item/tag — ordem não gerada');
        return null;
    }

    const origem = {
        id_nivel_loc1: strNivelLoc(gateway.id_nivel_loc1),
        id_nivel_loc2: strNivelLoc(gateway.id_nivel_loc2),
        id_nivel_loc3: strNivelLoc(gateway.id_nivel_loc3),
        id_nivel_loc4: strNivelLoc(gateway.id_nivel_loc4)
    };

    let destino = {
        id_nivel_loc1: strNivelLoc(gateway.id_nivel_loc1_destino),
        id_nivel_loc2: strNivelLoc(gateway.id_nivel_loc2_destino),
        id_nivel_loc3: strNivelLoc(gateway.id_nivel_loc3_destino),
        id_nivel_loc4: strNivelLoc(gateway.id_nivel_loc4_destino)
    };
    let origemDestino = 'coletor';

    if (!destino.id_nivel_loc1 && !destino.id_nivel_loc2 && !destino.id_nivel_loc3 && !destino.id_nivel_loc4) {
        const idCategoria = _regBase.id_categoria ? String(_regBase.id_categoria) : '';
        if (!idCategoria) {
            console.log(tag + ' Sem destino no gateway e sem categoria do item');
            return null;
        }
        const categoriaBase = await Categoria.findOne({ _id: idCategoria }).lean();
        if (!categoriaBase) {
            console.log(tag + ' Categoria não encontrada para destino da ordem');
            return null;
        }
        destino = {
            id_nivel_loc1: strNivelLoc(categoriaBase.id_nivel_loc1),
            id_nivel_loc2: strNivelLoc(categoriaBase.id_nivel_loc2),
            id_nivel_loc3: strNivelLoc(categoriaBase.id_nivel_loc3),
            id_nivel_loc4: strNivelLoc(categoriaBase.id_nivel_loc4)
        };
        origemDestino = 'categoria';
    }

    if (!destino.id_nivel_loc1 && !destino.id_nivel_loc2 && !destino.id_nivel_loc3 && !destino.id_nivel_loc4) {
        console.log(tag + ' Destino da ordem vazio — não gerada');
        return null;
    }

    const now = moment().toDate();
    const nowPlus30 = new Date(now.getTime() + 30 * 60 * 1000);

    const criterioItem = [];
    if (idItem) criterioItem.push({ id_item: idItem });
    if (tagLeitura) criterioItem.push({ tag: tagLeitura });

    const filtroExistente = {
        id_conta: _regBase.id_conta,
        status: { $in: ['aberta', 'parcial', 'pendente', 'partida'] },
        itens: {
            $elemMatch: {
                $and: [
                    { $or: criterioItem },
                    {
                        $or: [
                            { status_destino: 'pendente' },
                            { status_destino: '' },
                            { status_destino: null }
                        ]
                    }
                ]
            }
        }
    };
    if (destino.id_nivel_loc1) filtroExistente.id_nivel_loc1_destino = destino.id_nivel_loc1;
    if (destino.id_nivel_loc2) filtroExistente.id_nivel_loc2_destino = destino.id_nivel_loc2;
    if (destino.id_nivel_loc3) filtroExistente.id_nivel_loc3_destino = destino.id_nivel_loc3;
    if (destino.id_nivel_loc4) filtroExistente.id_nivel_loc4_destino = destino.id_nivel_loc4;

    const existente = await Posicao.findOne(filtroExistente).sort({ createdAt: -1 });
    if (existente) {
        const linha = (existente.itens || []).find(function (i) {
            if (idItem && String(i.id_item || '') === idItem) return true;
            if (tagLeitura && String(i.tag || '').trim() === tagLeitura) return true;
            return false;
        });
        if (linha) {
            linha.rssi = _regBase.rssi != null ? String(_regBase.rssi) : (linha.rssi || '');
            linha.id_gatweway = _regBase.id_gateway || linha.id_gatweway || '';
            linha.status_data = now;
            if (!linha.id_item && idItem) linha.id_item = idItem;
            if (!linha.id_categoria && _regBase.id_categoria) linha.id_categoria = _regBase.id_categoria;
            if (!linha.tag && tagLeitura) linha.tag = tagLeitura;
        }
        existente.id_doc = _regBase._id;
        existente.status_data = now;
        existente.partida_data = existente.partida_data || now;
        await existente.save();
        console.log(tag + ' Ordem atualizada (1 item) tag=' + tagLeitura + ' posicao=' + existente._id);
        return existente;
    }

    const criada = await Posicao.create({
        id_conta: _regBase.id_conta,
        id_colaborador: _regBase.id_colaborador || '',
        ativo: '1',
        id_doc: _regBase._id,
        descricao: 'Ordem de Posição Esperada (Automática)',
        icone: 'portal',
        partida_data: now,
        tolerancia: 30,
        previsao_chegada_data: nowPlus30,
        previsao_chegada_tolerancia: 30,
        status: 'aberta',
        status_data: now,
        total_itens: 1,
        total_concluido: 0,
        id_nivel_loc1: origem.id_nivel_loc1 || null,
        id_nivel_loc2: origem.id_nivel_loc2 || null,
        id_nivel_loc3: origem.id_nivel_loc3 || null,
        id_nivel_loc4: origem.id_nivel_loc4 || null,
        itens: [{
            id_item: idItem || null,
            id_categoria: _regBase.id_categoria || null,
            tag: tagLeitura,
            ean: '',
            rssi: _regBase.rssi != null ? String(_regBase.rssi) : '',
            quantidade: 1,
            status: 'concluido',
            status_data: now,
            id_gatweway: _regBase.id_gateway || '',
            id_colaborador: _regBase.id_colaborador || '',
            status_destino: 'pendente',
            status_destino_data: null
        }],
        id_nivel_loc1_destino: destino.id_nivel_loc1 || null,
        id_nivel_loc2_destino: destino.id_nivel_loc2 || null,
        id_nivel_loc3_destino: destino.id_nivel_loc3 || null,
        id_nivel_loc4_destino: destino.id_nivel_loc4 || null
    });

    console.log(
        tag + ' Ordem criada (destino ' + origemDestino + ', 1 item) tag=' + tagLeitura +
        ' posicao=' + criada._id
    );
    return criada;
}

/**
 * Associação por janela temporal ±intervalo no mesmo gateway (gera_associao = 1).
 */
async function checkAssociacao(_reg, logTag) {
    const tag = logTag || '[associacao]';

    const gateway = await Gateway.findOne({ _id: _reg.id_gateway, ativo: 1 }).lean();
    if (!gateway || Number(gateway.gera_associao) === 0) {
        console.log(tag + ' gateway sem gera_associao — descartado');
        return;
    }

    const associacao = await Associacao.findOne({
        ativo: '1',
        $or: [
            { id_item: _reg.id_item },
            { id_categoria: _reg.id_categoria }
        ]
    });

    if (!associacao) {
        console.log(tag + ' regra de associação não encontrada');
        return;
    }

    const associadosValidos = (associacao.associados || []).filter(function (associado) {
        const idItem = (associado.id_item || '').trim();
        const idCategoria = (associado.id_categoria || '').trim();
        return idItem === '' || idCategoria === '';
    });

    if (associadosValidos.length === 0) {
        console.log(tag + ' sem associação genérica');
        return;
    }

    const intervaloSegundos = Number(associacao.intervalo) > 0 ? Number(associacao.intervalo) : 5;
    const janelaMs = (intervaloSegundos + 5) * 1000;

    const associacaoRecente = await AssociacaoRegistro.findOne({
        tag: _reg.tag,
        id_gateway: _reg.id_gateway,
        createdAt: { $gte: new Date(Date.now() - janelaMs) }
    }).sort({ createdAt: -1 }).lean();

    if (associacaoRecente) {
        console.log(tag + ' associação recente duplicada — ignorado');
        return;
    }

    const esperaMs = (Number(associacao.intervalo) * 1000) + 1000 || 8000;
    console.log(tag + ' aguardando ' + associacao.intervalo + 's para confirmar leituras...');
    await delay(esperaMs);

    const associacaoAposEspera = await AssociacaoRegistro.findOne({
        tag: _reg.tag,
        id_gateway: _reg.id_gateway,
        createdAt: { $gte: new Date(Date.now() - janelaMs) }
    }).sort({ createdAt: -1 }).lean();

    if (associacaoAposEspera) {
        console.log(tag + ' associação criada por outro ciclo — ignorado');
        return;
    }

    const base = new Date(_reg.data_registro || _reg.data_permanecia || new Date());
    const inicio = new Date(base.getTime() - (intervaloSegundos * 1000));
    const fim = new Date(base.getTime() + (intervaloSegundos * 1000));

    const registrosIntervalo = await Registro.find({
        data_registro: { $gte: inicio, $lte: fim },
        id_gateway: _reg.id_gateway,
        tag: { $ne: _reg.tag }
    }).sort({ data_registro: -1 });

    // 1 por tag (mais recente): evita duplicar o mesmo item quando intervalo_ausencia gera vários entradas
    const unicosPorTag = [];
    const tagsVistas = new Set();
    for (let i = 0; i < registrosIntervalo.length; i++) {
        const r = registrosIntervalo[i];
        const tKey = String(r.tag || '').trim().toUpperCase();
        if (!tKey || tagsVistas.has(tKey)) continue;
        tagsVistas.add(tKey);
        unicosPorTag.push(r);
    }

    const qtdEncontrada = unicosPorTag.length;
    const qtdEsperada = associadosValidos[0].quantidade;

    const asssociao_reg = {
        id_conta: _reg.id_conta,
        id_registro: _reg._id,
        id_colaborador: _reg.id_colaborador || '',
        id_gateway: _reg.id_gateway,
        id_item: _reg.id_item,
        id_categoria: _reg.id_categoria,
        tag: _reg.tag,
        rssi: _reg.rssi,
        data_registro: _reg.data_registro,
        quantidade_esperada: qtdEsperada,
        quantidade_encontrada: qtdEncontrada,
        status: qtdEsperada == qtdEncontrada ? 'associacao_ok' : 'associacao_erro',
        associados: []
    };

    for (let i = 0; i < unicosPorTag.length; i++) {
        asssociao_reg.associados.push({
            id_registro: unicosPorTag[i]._id,
            id_item: unicosPorTag[i].id_item,
            id_categoria: unicosPorTag[i].id_categoria,
            tag: unicosPorTag[i].tag,
            rssi: unicosPorTag[i].rssi,
            data_leitura: unicosPorTag[i].data_permanecia
        });
    }

    await new AssociacaoRegistro(asssociao_reg).save();
    console.log(tag + ' registro de associação criado (' + qtdEncontrada + ' tags únicas)');
    // Ordens NÃO são mais geradas aqui — ver posicao_esperada_auto em posProcessamentoNovoRegistro
}

/**
 * Pós-processamento após novo ciclo de registro (tracking / registros).
 * - posicao_esperada_auto = 2 → checa/atualiza ordem no destino
 * - posicao_esperada_auto = 1 → gera/atualiza 1 ordem por item (sem depender de associação)
 * - gera_associao = 1 → associação (independente das ordens)
 * @param {object} reg — documento Registro já salvo
 * @param {object} [gateway] — gateway já carregado (opcional)
 * @param {{ logTag?: string, fireAndForgetAssociacao?: boolean }} [opts]
 */
async function posProcessamentoNovoRegistro(reg, gateway, opts) {
    opts = opts || {};
    const logTag = opts.logTag || '[registro-pos]';

    if (!reg || !reg._id) return;

    const gw = gateway || await Gateway.findOne({ _id: reg.id_gateway, ativo: 1 }).lean();
    if (!gw) return;

    // auto=2: checagem no destino (entrada)
    await posProcessamentoChegadaPosicao(reg, gw, logTag);

    // auto=1: gera/atualiza ordem do próprio item (desvinculado de associação)
    if (Number(gw.posicao_esperada_auto) === 1) {
        try {
            await gerarOrdemPosicaoEsperada(reg, gw, logTag);
        } catch (errOrd) {
            console.error(logTag + ' erro ao gerar ordem:', errOrd && errOrd.message ? errOrd.message : errOrd);
        }
    }

    if (Number(gw.gera_associao) === 1) {
        const runAssociacao = function () {
            return checkAssociacao(reg, logTag).catch(function (err) {
                console.error(logTag + ' erro em associação:', err && err.message ? err.message : err);
            });
        };
        if (opts.fireAndForgetAssociacao !== false) {
            void runAssociacao();
        } else {
            await runAssociacao();
        }
    }
}

module.exports = {
    posProcessamentoNovoRegistro,
    posProcessamentoChegadaPosicao,
    checkAssociacao,
    gerarOrdemPosicaoEsperada,
    checkPosicaoEsperadaEntrada,
    concluirItemPosicaoChegada,
    gatewayDeveChecarPosicaoDestino
};