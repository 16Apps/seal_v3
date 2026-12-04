const shortid = require('shortid');
const moment = require('moment');

const Gateway = require('../models/gateway');
const Item = require('../models/item');
const Registro = require('../models/registro');
const TrackingRegra = require('../models/trackingregra');
const TrackingGuarda = require('../models/trackingguarda');
const {
    posProcessamentoNovoRegistro,
    posProcessamentoChegadaPosicao
} = require('../helpers/registroPosProcessamento');
const {
    sincronizarSequenceItemNaPrimeiraEtapa,
    pollPendentesSequencePrimeiraEtapa
} = require('../helpers/sincronizarSequenceSepioo');

module.exports = (app, dbConnection) => {

    /**
     * Disputa em memória (alinhado ao Aferidor): leituras + janela + campeão por tag.
     * Evita persistir TrackingGuarda a cada leitura e permite fechar janela no relógio.
     */
    const disputaMemoria = new Map();
    const MAX_LEITURAS_MEMORIA = 5000;
    const SWEEP_JANELA_MS = 1000;
    const SEQUENCE_POLL_MS = 45000;
    const _sweeping = new Set();

    function chaveDisputaMemoria(idConta, tag) {
        return strId(idConta) + '::' + String(tag || '').trim();
    }

    function obterEstadoDisputa(idConta, tag) {
        const k = chaveDisputaMemoria(idConta, tag);
        if (!disputaMemoria.has(k)) {
            disputaMemoria.set(k, {
                id_conta: strId(idConta),
                tag: String(tag || '').trim(),
                janela_inicio: null,
                janela_fim: null,
                leituras: [],
                id_gateway_campeao: null,
                id_tracking_regra: null,
                // Troca de endereço/gateway: exige 2 vitórias consecutivas do mesmo desafiante
                id_gateway_candidato_troca: null,
                vitorias_candidato_troca: 0
            });
        }
        return disputaMemoria.get(k);
    }

    function resetConfirmacaoTroca(st) {
        if (!st) return;
        st.id_gateway_candidato_troca = null;
        st.vitorias_candidato_troca = 0;
    }

    function exigenciaVitoriasTroca(regra) {
        const n = numParam(regra && regra.vitorias_para_troca);
        if (n <= 0) return 2;
        return Math.max(1, Math.floor(n));
    }

    /**
     * Troca de local/gateway após N vitórias consecutivas do mesmo desafiante
     * (N = regra.vitorias_para_troca, default 2). Vitória do atual zera o contador.
     */
    function registrarVitoriaDesafiante(st, idGatewayVencedor, precisaTroca, exigidas) {
        const need = Math.max(1, numParam(exigidas) || 2);
        if (!precisaTroca) {
            resetConfirmacaoTroca(st);
            return { confirmar: true, aguardando: false, vitorias: 0, idCandidato: null, exigidas: need };
        }
        const idWin = strId(idGatewayVencedor);
        if (!idWin) {
            return { confirmar: true, aguardando: false, vitorias: 0, idCandidato: null, exigidas: need };
        }
        if (strId(st && st.id_gateway_candidato_troca) !== idWin) {
            if (st) {
                st.id_gateway_candidato_troca = idWin;
                st.vitorias_candidato_troca = 1;
            }
            if (need <= 1) {
                resetConfirmacaoTroca(st);
                return { confirmar: true, aguardando: false, vitorias: 1, idCandidato: idWin, exigidas: need };
            }
            return { confirmar: false, aguardando: true, vitorias: 1, idCandidato: idWin, exigidas: need };
        }
        const v = (numParam(st && st.vitorias_candidato_troca) || 0) + 1;
        if (st) st.vitorias_candidato_troca = v;
        if (v >= need) {
            resetConfirmacaoTroca(st);
            return { confirmar: true, aguardando: false, vitorias: v, idCandidato: idWin, exigidas: need };
        }
        return { confirmar: false, aguardando: true, vitorias: v, idCandidato: idWin, exigidas: need };
    }

    async function carregarRegraGateway(gateway) {
        if (!gateway || !gateway.id_tracking_regra) return null;
        return TrackingRegra.findOne({ _id: gateway.id_tracking_regra, ativo: 1 });
    }

    /**
     * Vitórias exigidas + se prioridade do vencedor derruba gordura/anti-flap.
     */
    async function resolverExigenciaTroca({ regraBase, gatewayVencedor, gatewayCampeao }) {
        let regraWin = regraBase;
        if (gatewayVencedor && strId(gatewayVencedor.id_tracking_regra) !== strId(regraBase && regraBase._id)) {
            const r = await carregarRegraGateway(gatewayVencedor);
            if (r) regraWin = r;
        } else if (gatewayVencedor && !regraWin) {
            regraWin = await carregarRegraGateway(gatewayVencedor);
        }

        let exigidas = exigenciaVitoriasTroca(regraWin);
        const prioridadeWin = numParam(regraWin && regraWin.prioridade);
        let prioridadeCamp = 0;
        let regraCamp = null;
        if (gatewayCampeao) {
            regraCamp = await carregarRegraGateway(gatewayCampeao);
            prioridadeCamp = numParam(regraCamp && regraCamp.prioridade);
        }

        const prioridadePrevalece = prioridadeWin > prioridadeCamp;
        if (prioridadePrevalece) {
            exigidas = 1;
        }

        return {
            regraWin: regraWin,
            regraCamp: regraCamp,
            exigidas: exigidas,
            prioridadeWin: prioridadeWin,
            prioridadeCamp: prioridadeCamp,
            prioridadePrevalece: prioridadePrevalece
        };
    }

    function locFromUltimoRegistro(ultimoRegistro) {
        if (!ultimoRegistro) {
            return {
                id_nivel_loc1: '', id_nivel_loc2: '', id_nivel_loc3: '', id_nivel_loc4: '',
                id_nivel_loc1_final: '', id_nivel_loc2_final: '', id_nivel_loc3_final: '', id_nivel_loc4_final: ''
            };
        }
        return {
            id_nivel_loc1: ultimoRegistro.id_nivel_loc1 || '',
            id_nivel_loc2: ultimoRegistro.id_nivel_loc2 || '',
            id_nivel_loc3: ultimoRegistro.id_nivel_loc3 || '',
            id_nivel_loc4: ultimoRegistro.id_nivel_loc4 || '',
            id_nivel_loc1_final: ultimoRegistro.id_nivel_loc1_final || '',
            id_nivel_loc2_final: ultimoRegistro.id_nivel_loc2_final || '',
            id_nivel_loc3_final: ultimoRegistro.id_nivel_loc3_final || '',
            id_nivel_loc4_final: ultimoRegistro.id_nivel_loc4_final || ''
        };
    }

    function abrirJanelaEstado(st, inicio, janelaSeg) {
        const seg = numParam(janelaSeg);
        const iniMs = new Date(inicio).getTime();
        st.janela_inicio = new Date(iniMs);
        st.janela_fim = new Date(iniMs + seg * 1000);
    }

    function leiturasNaJanelaFechada(st, ini, fim) {
        const tIni = new Date(ini).getTime();
        const tFim = new Date(fim).getTime();
        return (st.leituras || []).filter(function (l) {
            if (!l || !l.data_leitura) return false;
            const t = new Date(l.data_leitura).getTime();
            return Number.isFinite(t) && t >= tIni && t <= tFim;
        });
    }

    function trimLeiturasMemoria(st) {
        if (!st || !Array.isArray(st.leituras)) return;
        if (st.leituras.length > MAX_LEITURAS_MEMORIA) {
            st.leituras = st.leituras.slice(-MAX_LEITURAS_MEMORIA);
        }
    }

    function idCampeaoPosAvaliacao(st, avaliacao) {
        const g = (avaliacao && avaliacao.metricas && avaliacao.metricas.gordura) || {};
        if (g.id_final) return strId(g.id_final);
        if (avaliacao && avaliacao.ok && avaliacao.candidato) return strId(avaliacao.candidato.id_gateway);
        if (avaliacao && avaliacao.id_campeao_mantido) return strId(avaliacao.id_campeao_mantido);
        return st.id_gateway_campeao || null;
    }

    /**
     * Fecha uma janela, resolve campeão e aplica localização (como executarChecagemJanela do Aferidor).
     */
    async function fecharJanelaDisputaMemoria(st, params) {
        params = params || {};
        if (!st || !st.janela_inicio || !st.janela_fim) {
            return { fechou: false, motivo: 'Sem janela aberta' };
        }

        const regra = params.regra;
        const janelaIni = st.janela_inicio;
        const janelaFim = st.janela_fim;
        const dataRef = params.dataRef || janelaFim;
        const simular = !!params.simular;

        const leiturasJanela = leiturasNaJanelaFechada(st, janelaIni, janelaFim);
        const idCampeaoAntes = st.id_gateway_campeao ||
            (params.gatewayCampeao && params.gatewayCampeao._id) ||
            null;

        const avaliacao = avaliarGuarda({
            leituras: leiturasJanela,
            janela_inicio: janelaIni,
            janela_fim: janelaFim
        }, regra, {
            dataRef: dataRef,
            idGatewayCampeao: idCampeaoAntes
        });

        let avaliacaoFinal = avaliacao;
        let gatewayAplicar = params.gatewayLeitura;
        const idWinProv = avaliacao.candidato && avaliacao.candidato.id_gateway;
        if (idWinProv && strId(idWinProv) !== strId(params.gatewayLeitura && params.gatewayLeitura._id)) {
            const gwWinProv = await Gateway.findOne({ _id: idWinProv, ativo: 1 });
            if (gwWinProv) gatewayAplicar = gwWinProv;
        } else if (avaliacao.candidato && avaliacao.candidato.id_gateway) {
            const gwCand = await Gateway.findOne({ _id: avaliacao.candidato.id_gateway, ativo: 1 });
            if (gwCand) gatewayAplicar = gwCand;
        }

        const exigencia = await resolverExigenciaTroca({
            regraBase: regra,
            gatewayVencedor: gatewayAplicar,
            gatewayCampeao: params.gatewayCampeao
        });

        // Prioridade maior no desafiante: não deixa gordura bloquear a troca
        if (
            !avaliacaoFinal.ok &&
            avaliacaoFinal.ganhouPorGordura &&
            avaliacaoFinal.candidato &&
            exigencia.prioridadePrevalece
        ) {
            avaliacaoFinal = Object.assign({}, avaliacaoFinal, {
                ok: true,
                ganhouPorGordura: false,
                motivo: 'Prioridade da regra do desafiante prevalece sobre gordura'
            });
        }

        const idCampeaoNovo = idCampeaoPosAvaliacao(st, avaliacaoFinal);
        if (idCampeaoNovo) st.id_gateway_campeao = idCampeaoNovo;

        const janelaSeg = numParam(regra && regra.janela_analise);
        abrirJanelaEstado(st, janelaFim, janelaSeg);

        const resultado = {
            fechou: true,
            avaliacao: avaliacaoFinal,
            applied: false,
            aplicado: null,
            pending: !avaliacaoFinal.ok,
            janela_fechada: { inicio: janelaIni, fim: janelaFim, leituras: leiturasJanela.length },
            exigencia_troca: exigencia
        };

        if (!avaliacaoFinal.ok || !avaliacaoFinal.candidato) {
            return resultado;
        }

        const amostraWin = avaliacaoFinal.candidato.amostra;
        const locVencedor = {
            id_nivel_loc1: (amostraWin && amostraWin.id_nivel_loc1) || '',
            id_nivel_loc2: (amostraWin && amostraWin.id_nivel_loc2) || '',
            id_nivel_loc3: (amostraWin && amostraWin.id_nivel_loc3) || '',
            id_nivel_loc4: (amostraWin && amostraWin.id_nivel_loc4) || '',
            id_nivel_loc1_final: (amostraWin && amostraWin.id_nivel_loc1_final) || '',
            id_nivel_loc2_final: (amostraWin && amostraWin.id_nivel_loc2_final) || '',
            id_nivel_loc3_final: (amostraWin && amostraWin.id_nivel_loc3_final) || '',
            id_nivel_loc4_final: (amostraWin && amostraWin.id_nivel_loc4_final) || ''
        };

        const idWin = avaliacaoFinal.candidato.id_gateway;
        if (idWin && strId(idWin) !== strId(gatewayAplicar && gatewayAplicar._id)) {
            const gwWin = await Gateway.findOne({ _id: idWin, ativo: 1 });
            if (gwWin) gatewayAplicar = gwWin;
        }

        const dataLeitura = params.dataLeitura || new Date(janelaFim);
        const toleranciaSegRegra = numParam(
            (exigencia.regraWin && exigencia.regraWin.tolerancia_sem_leitura) != null
                ? exigencia.regraWin.tolerancia_sem_leitura
                : (regra && regra.tolerancia_sem_leitura)
        );
        const tol = resolverToleranciaVencedor({
            ultimoRegistro: params.ultimoRegistro,
            gatewayVencedorId: gatewayAplicar._id,
            locVencedor: locVencedor,
            dataLeitura: dataLeitura,
            toleranciaSeg: toleranciaSegRegra
        });

        if (tol.soPermanencia) {
            resetConfirmacaoTroca(st);
            if (!simular) {
                resultado.aplicado = await atualizarPermanencia({
                    gateway: gatewayAplicar,
                    item: params.item,
                    tag: params.tag,
                    loc: locVencedor,
                    leitura: amostraWin || params.leituraDoc,
                    dataLeitura: dataLeitura,
                    ultimoRegistro: params.ultimoRegistro
                });
            } else {
                resultado.aplicado = { retorno: 'Permanência (simulado)', status: 'permanencia', registro: params.ultimoRegistro };
            }
            resultado.applied = !simular;
            resultado.permanence = true;
            resultado.gatewayAplicar = gatewayAplicar;
            resultado.tolerancia = tol;
            return resultado;
        }

        const precisaTroca = !!(tol.trocaLocal || tol.trocaGateway);
        const confTroca = registrarVitoriaDesafiante(
            st,
            gatewayAplicar._id,
            precisaTroca,
            exigencia.exigidas
        );

        // Vitórias insuficientes: mantém permanência no registro atual (anti-flap)
        if (precisaTroca && confTroca.aguardando) {
            const locAtual = locFromUltimoRegistro(params.ultimoRegistro);
            let gatewayAtual = params.gatewayCampeao;
            if (!gatewayAtual || strId(gatewayAtual._id) !== strId(params.ultimoRegistro && params.ultimoRegistro.id_gateway)) {
                if (params.ultimoRegistro && params.ultimoRegistro.id_gateway) {
                    gatewayAtual = await Gateway.findOne({ _id: params.ultimoRegistro.id_gateway, ativo: 1 });
                }
            }
            if (!gatewayAtual) gatewayAtual = params.gatewayLeitura;

            const msgAguarda =
                `Troca pendente (${confTroca.vitorias}/${confTroca.exigidas} vitórias do desafiante); permanência no registro atual`;

            if (!simular && params.ultimoRegistro && gatewayAtual) {
                resultado.aplicado = await atualizarPermanencia({
                    gateway: gatewayAtual,
                    item: params.item,
                    tag: params.tag,
                    loc: locAtual,
                    leitura: amostraWin || params.leituraDoc,
                    dataLeitura: dataLeitura,
                    ultimoRegistro: params.ultimoRegistro
                });
                resultado.aplicado.retorno = msgAguarda;
            } else {
                resultado.aplicado = {
                    retorno: msgAguarda,
                    status: 'permanencia',
                    registro: params.ultimoRegistro,
                    novo: false
                };
            }
            resultado.applied = !simular;
            resultado.permanence = true;
            resultado.troca_pendente = true;
            resultado.confirmacao_troca = confTroca;
            resultado.gatewayAplicar = gatewayAtual;
            resultado.tolerancia = tol;
            return resultado;
        }

        if (!simular) {
            resultado.aplicado = await aplicarLocalizacao({
                gateway: gatewayAplicar,
                item: params.item,
                tag: params.tag,
                loc: locVencedor,
                leitura: amostraWin || params.leituraDoc,
                dataLeitura: dataLeitura,
                ultimoRegistro: params.ultimoRegistro,
                forcarNovoCiclo: !!tol.forcarNovoCiclo,
                gapSegundos: tol.gap
            });
        } else {
            resultado.aplicado = { retorno: 'Entrada (simulado)', status: 'entrada', registro: null, ciclo: true };
        }
        resultado.applied = !simular;
        resultado.ciclo = !!(resultado.aplicado && resultado.aplicado.ciclo);
        resultado.gatewayAplicar = gatewayAplicar;
        resultado.tolerancia = tol;
        resultado.confirmacao_troca = confTroca;
        return resultado;
    }

    async function rotacionarJanelasVencidas(st, params) {
        const limiteMs = Math.max(Date.now(), new Date(params.dataLeitura).getTime());
        let ultimo = null;
        while (st.janela_fim && new Date(st.janela_fim).getTime() <= limiteMs) {
            ultimo = await fecharJanelaDisputaMemoria(st, params);
        }
        return ultimo;
    }

    async function sweepJanelasMemoria() {
        disputaMemoria.forEach(function (st, k) {
            if (!st.janela_fim || _sweeping.has(k)) return;
            if (Date.now() < new Date(st.janela_fim).getTime()) return;

            _sweeping.add(k);
            (async function () {
                try {
                    if (!st.id_tracking_regra) {
                        _sweeping.delete(k);
                        return;
                    }
                    const ctx = await carregarContextoDisputa(st.id_conta, st.tag, st.id_tracking_regra);
                    if (!ctx) {
                        _sweeping.delete(k);
                        return;
                    }
                    while (st.janela_fim && Date.now() >= new Date(st.janela_fim).getTime()) {
                        await fecharJanelaDisputaMemoria(st, {
                            regra: ctx.regra,
                            item: ctx.item,
                            tag: st.tag,
                            ultimoRegistro: ctx.ultimoRegistro,
                            gatewayCampeao: ctx.gatewayCampeao,
                            gatewayLeitura: ctx.gatewayCampeao,
                            dataLeitura: st.janela_fim,
                            simular: false,
                            leituraDoc: null
                        });
                    }
                } catch (e) {
                    console.error('[tracking] sweep janela:', k, e && e.message);
                } finally {
                    _sweeping.delete(k);
                }
            })();
        });
    }

    async function carregarContextoDisputa(idConta, tag, idRegra) {
        const item = await Item.findOne({ tag: tag, id_conta: idConta });
        if (!item || strId(item.id_conta) !== strId(idConta)) return null;
        const regra = await TrackingRegra.findOne({ _id: idRegra, ativo: 1 });
        if (!regra) return null;
        const ultimoRegistro = await Registro.findOne({ tag: tag, id_conta: idConta })
            .sort({ createdAt: -1 })
            .limit(1);
        let gatewayCampeao = null;
        if (ultimoRegistro && ultimoRegistro.id_gateway) {
            gatewayCampeao = await Gateway.findOne({ _id: ultimoRegistro.id_gateway, ativo: 1 });
        }
        return { item: item, regra: regra, ultimoRegistro: ultimoRegistro, gatewayCampeao: gatewayCampeao };
    }

    /**
     * Todos os tempos da regra estão em segundos.
     * Parâmetro === 0 → ignorado (não aplica aquela restrição).
     */

    function parseDataLeituraBrasil(raw) {
        if (!raw && raw !== 0) {
            return moment().utcOffset(-3).toDate();
        }
        if (raw instanceof Date && !isNaN(raw.getTime())) {
            return raw;
        }
        const str = String(raw).trim();
        if (!str) {
            return moment().utcOffset(-3).toDate();
        }
        const mLocal = moment(str, 'YYYY-MM-DD HH:mm:ss', true);
        if (mLocal.isValid()) {
            return mLocal.utcOffset(-3, true).toDate();
        }
        const parsed = new Date(str);
        if (!isNaN(parsed.getTime())) return parsed;
        return moment().utcOffset(-3).toDate();
    }

    function strId(v) {
        if (v == null) return '';
        if (typeof v === 'object' && v._id) return String(v._id).trim();
        return String(v).trim();
    }

    /** Tag EPC/MAC: remove separadores e reinsere como AA:BB:CC:… (aceita entrada com ou sem ":"). */
    function formatarTagLeitura(valor) {
        if (valor == null) return '';
        const limpo = String(valor).replace(/[^0-9A-Fa-f]/g, '').toUpperCase();
        if (!limpo) return String(valor).trim();
        const pares = limpo.match(/.{1,2}/g);
        return pares ? pares.join(':') : limpo;
    }

    function numParam(v) {
        const n = Number(v);
        return Number.isFinite(n) ? n : 0;
    }

    function temNivel(...ids) {
        return ids.some(function (id) { return !!strId(id); });
    }

    function chaveLocal(l1, l2, l3, l4) {
        return [strId(l1), strId(l2), strId(l3), strId(l4)].join('|');
    }

    /** Mesmo local só se AMBOS tiverem nível preenchido e a chave coincidir (vazio≠vazio). */
    function mesmoLocalReal(a1, a2, a3, a4, b1, b2, b3, b4) {
        if (!temNivel(a1, a2, a3, a4) || !temNivel(b1, b2, b3, b4)) return false;
        return chaveLocal(a1, a2, a3, a4) === chaveLocal(b1, b2, b3, b4);
    }

    function diffSegundos(de, ate) {
        return Math.floor((new Date(ate).getTime() - new Date(de).getTime()) / 1000);
    }

    function descricaoMovimento(item, loc) {
        if (loc.id_nivel_loc4 && strId(item.id_nivel_loc4) !== strId(loc.id_nivel_loc4)) {
            return 'Movimentado Nível 4 de ' + (item.id_nivel_loc4 || '—') + ' para ' + loc.id_nivel_loc4;
        }
        if (loc.id_nivel_loc3 && strId(item.id_nivel_loc3) !== strId(loc.id_nivel_loc3)) {
            return 'Movimentado Nível 3 de ' + (item.id_nivel_loc3 || '—') + ' para ' + loc.id_nivel_loc3;
        }
        if (loc.id_nivel_loc2 && strId(item.id_nivel_loc2) !== strId(loc.id_nivel_loc2)) {
            return 'Movimentado Nível 2 de ' + (item.id_nivel_loc2 || '—') + ' para ' + loc.id_nivel_loc2;
        }
        if (loc.id_nivel_loc1 && strId(item.id_nivel_loc1) !== strId(loc.id_nivel_loc1)) {
            return 'Movimentado Nível 1 de ' + (item.id_nivel_loc1 || '—') + ' para ' + loc.id_nivel_loc1;
        }
        return 'Entrada em nova localização';
    }

    async function resolverGatewayPorTokem(tokem) {
        let gateway = await Gateway.findOne({ tokem: String(tokem || '').trim(), ativo: 1 });
        if (!gateway) return null;

        if (gateway.tokem_associado) {
            const visited = new Set();
            let current = gateway;
            while (current && current.tokem_associado) {
                if (visited.has(current.tokem)) break;
                visited.add(current.tokem);
                const primary = await Gateway.findOne({
                    tokem: String(current.tokem_associado).trim(),
                    ativo: 1
                });
                if (!primary) break;
                current = primary;
            }
            gateway = current;
        }
        return gateway;
    }

    function resolverLocalizacao(body, gateway) {
        const loc = {
            id_nivel_loc1: strId(body.id_nivel_loc1),
            id_nivel_loc2: strId(body.id_nivel_loc2),
            id_nivel_loc3: strId(body.id_nivel_loc3),
            id_nivel_loc4: strId(body.id_nivel_loc4),
            id_nivel_loc1_final: strId(body.id_nivel_loc1_final),
            id_nivel_loc2_final: strId(body.id_nivel_loc2_final),
            id_nivel_loc3_final: strId(body.id_nivel_loc3_final),
            id_nivel_loc4_final: strId(body.id_nivel_loc4_final)
        };

        if (!temNivel(loc.id_nivel_loc1, loc.id_nivel_loc2, loc.id_nivel_loc3, loc.id_nivel_loc4)) {
            loc.id_nivel_loc1 = strId(gateway.id_nivel_loc1);
            loc.id_nivel_loc2 = strId(gateway.id_nivel_loc2);
            loc.id_nivel_loc3 = strId(gateway.id_nivel_loc3);
            loc.id_nivel_loc4 = strId(gateway.id_nivel_loc4);
        }

        if (!temNivel(loc.id_nivel_loc1_final, loc.id_nivel_loc2_final, loc.id_nivel_loc3_final, loc.id_nivel_loc4_final)) {
            loc.id_nivel_loc1_final = strId(gateway.id_nivel_loc1_destino);
            loc.id_nivel_loc2_final = strId(gateway.id_nivel_loc2_destino);
            loc.id_nivel_loc3_final = strId(gateway.id_nivel_loc3_destino);
            loc.id_nivel_loc4_final = strId(gateway.id_nivel_loc4_destino);
        }

        return loc;
    }

    /**
     * minima_rssi = limiar absoluto em dBm.
     * Usuário informa 30 → trata como -30. Leitura precisa ser >= limiar (-37 ok, -35 com limiar -30 ignora).
     * 0 → ignora o filtro.
     * Entre leituras, maior valor algébrico vence (-37 é melhor que -38).
     */
    function limiarRssi(minimaRssi) {
        const n = numParam(minimaRssi);
        if (n === 0) return null;
        return n > 0 ? -n : n;
    }

    function rssiAtendeMinimo(rssi, regra) {
        const limiar = limiarRssi(regra && regra.minima_rssi);
        if (limiar == null) return true;
        const r = Number(rssi);
        if (!Number.isFinite(r)) return false;
        return r >= limiar;
    }

    function resumoRegra(regra) {
        if (!regra) return null;
        return {
            _id: regra._id,
            descricao: regra.descricao || '',
            janela_analise: numParam(regra.janela_analise),
            gordura_percentual: numParam(regra.gordura_percentual),
            minima_rssi: numParam(regra.minima_rssi),
            tolerancia_sem_leitura: numParam(regra.tolerancia_sem_leitura),
            vitorias_para_troca: exigenciaVitoriasTroca(regra),
            prioridade: numParam(regra.prioridade),
            ativo: regra.ativo
        };
    }

    /**
     * Vantagem percentual do desafiante sobre o campeão (mesma regra do Aferidor).
     */
    function vantagemPercentual(valorCampeao, valorDesafiante, opts) {
        opts = opts || {};
        const c = Number(valorCampeao);
        const d = Number(valorDesafiante);
        if (!Number.isFinite(c) || !Number.isFinite(d)) return null;
        const base = opts.usarAbs ? Math.abs(c) : c;
        if (!(base > 0)) return null;
        return ((d - c) / base) * 100;
    }

    /**
     * Métricas por gateway na janela (após filtro RSSI).
     */
    function calcularMetricasPorGateway(leituras, tIni, tFim, regra) {
        const mapa = {};
        const tIniMs = tIni ? new Date(tIni).getTime() : null;
        const tFimMs = tFim ? new Date(tFim).getTime() : null;

        (leituras || []).forEach(function (l) {
            if (!l) return;
            if (tIniMs != null || tFimMs != null) {
                const t = l.data_leitura ? new Date(l.data_leitura).getTime() : NaN;
                if (!Number.isFinite(t)) return;
                if (tIniMs != null && t < tIniMs) return;
                if (tFimMs != null && t > tFimMs) return;
            }
            if (!rssiAtendeMinimo(l.rssi, regra)) return;

            const idGw = strId(l.id_gateway);
            if (!idGw) return;

            if (!mapa[idGw]) {
                mapa[idGw] = {
                    id_gateway: idGw,
                    qtd: 0,
                    somaRssi: 0,
                    qtdRssi: 0,
                    media: null,
                    melhor: null,
                    melhor_rssi: -Infinity,
                    leituras: [],
                    amostra: l
                };
            }
            const m = mapa[idGw];
            m.qtd += 1;
            m.leituras.push(l);
            const rssi = Number(l.rssi);
            if (Number.isFinite(rssi)) {
                m.somaRssi += rssi;
                m.qtdRssi += 1;
                if (m.melhor == null || rssi > m.melhor) {
                    m.melhor = rssi;
                    m.melhor_rssi = rssi;
                    m.amostra = l;
                }
            }
        });

        Object.keys(mapa).forEach(function (idGw) {
            const m = mapa[idGw];
            m.media = m.qtdRssi > 0 ? (m.somaRssi / m.qtdRssi) : null;
            if (!Number.isFinite(m.melhor_rssi)) m.melhor_rssi = m.melhor;
        });
        return mapa;
    }

    /**
     * Placar 3 critérios (qtd, média RSSI, melhor RSSI) — igual ao Aferidor.
     */
    function calcularVencedorDisputa(porGw) {
        const ids = Object.keys(porGw || {});
        const resultadoVazio = {
            id_gateway: null,
            placar: {},
            criterios: {},
            empate: true,
            grupos: []
        };
        if (!ids.length) return resultadoVazio;

        const placar = {};
        ids.forEach(function (id) {
            placar[id] = { qtd: 0, media: 0, melhor: 0, total: 0 };
        });

        function disputaCriterio(campo, maiorMelhor) {
            let melhorVal = null;
            const ganhadores = [];
            ids.forEach(function (id) {
                let v = porGw[id][campo];
                if (v == null || !Number.isFinite(Number(v))) return;
                v = Number(v);
                if (melhorVal == null) {
                    melhorVal = v;
                    ganhadores.length = 0;
                    ganhadores.push(id);
                    return;
                }
                if (maiorMelhor) {
                    if (v > melhorVal) { melhorVal = v; ganhadores.length = 0; ganhadores.push(id); }
                    else if (v === melhorVal) ganhadores.push(id);
                } else {
                    if (v < melhorVal) { melhorVal = v; ganhadores.length = 0; ganhadores.push(id); }
                    else if (v === melhorVal) ganhadores.push(id);
                }
            });
            if (ganhadores.length === 1) {
                placar[ganhadores[0]][campo] = 1;
                placar[ganhadores[0]].total += 1;
            }
            return { valor: melhorVal, ganhadores: ganhadores };
        }

        const dQtd = disputaCriterio('qtd', true);
        const dMedia = disputaCriterio('media', true);
        const dMelhor = disputaCriterio('melhor', true);

        let vencedorId = null;
        let melhorTotal = -1;
        ids.forEach(function (id) {
            if (placar[id].total > melhorTotal) {
                melhorTotal = placar[id].total;
                vencedorId = id;
            } else if (placar[id].total === melhorTotal) {
                vencedorId = null;
            }
        });

        const grupos = ids.map(function (id) {
            const m = porGw[id];
            return {
                key: id,
                id_gateway: id,
                count: m.qtd,
                melhor_rssi: Number.isFinite(m.melhor_rssi) ? m.melhor_rssi : m.melhor,
                amostra: m.amostra,
                leituras: m.leituras,
                media: m.media
            };
        }).sort(function (a, b) {
            if (b.count !== a.count) return b.count - a.count;
            return (b.melhor_rssi || -Infinity) - (a.melhor_rssi || -Infinity);
        });

        return {
            id_gateway: vencedorId,
            placar: placar,
            criterios: { qtd: dQtd, media: dMedia, melhor: dMelhor },
            empate: !vencedorId && melhorTotal >= 0,
            grupos: grupos
        };
    }

    /**
     * Gordura ao trocar campeão (mesma lógica do Aferidor).
     * 2+ pontos no placar → vencedor assume; 0–1 ponto → gordura nos 3 tópicos.
     */
    function aplicarGorduraDisputa(venc, porGw, idCampeaoAtual, gorduraPct) {
        const gordura = numParam(gorduraPct);
        const resultado = {
            id_gateway: venc && venc.id_gateway ? venc.id_gateway : null,
            empate: !!(venc && venc.empate),
            placar: (venc && venc.placar) || {},
            ganhouPorGordura: false,
            gorduraExigida: gordura,
            vantagens: null,
            motivoGordura: null
        };

        if (!venc || !venc.id_gateway || gordura <= 0 || !strId(idCampeaoAtual)) return resultado;

        const idCamp = strId(idCampeaoAtual);
        const idCand = strId(venc.id_gateway);
        if (!idCamp || !idCand || idCamp === idCand) return resultado;

        const placarCand = (venc.placar && venc.placar[idCand]) || {};
        const pontosVencedor = Number(placarCand.total) || 0;
        if (pontosVencedor >= 2) {
            resultado.motivoGordura =
                'Troca pelo placar (' + pontosVencedor + '/3 critérios); gordura não bloqueia com 2+ pontos.';
            return resultado;
        }

        const mCamp = porGw[idCamp];
        const mCand = porGw[idCand];
        if (!mCamp || !mCand) return resultado;

        const pctQtd = vantagemPercentual(mCamp.qtd || 0, mCand.qtd || 0, { usarAbs: false });
        const pctMedia = vantagemPercentual(mCamp.media, mCand.media, { usarAbs: true });
        const pctMelhor = vantagemPercentual(mCamp.melhor, mCand.melhor, { usarAbs: true });

        resultado.vantagens = { qtd: pctQtd, media: pctMedia, melhor: pctMelhor };

        function atende(pct) {
            return pct != null && pct >= gordura;
        }

        if (!(atende(pctQtd) && atende(pctMedia) && atende(pctMelhor))) {
            resultado.id_gateway = idCamp;
            resultado.empate = false;
            resultado.ganhouPorGordura = true;
            resultado.motivoGordura =
                `Campeão mantido por gordura (${gordura}% nos 3 critérios). ` +
                `Vantagens: qtd ${pctQtd != null ? pctQtd.toFixed(1) + '%' : '—'}, ` +
                `média ${pctMedia != null ? pctMedia.toFixed(1) + '%' : '—'}, ` +
                `melhor ${pctMelhor != null ? pctMelhor.toFixed(1) + '%' : '—'}.`;
        }

        return resultado;
    }

    function resumoGateway(gw) {
        if (!gw) return null;
        return {
            _id: gw._id || gw.id || null,
            descricao: gw.descricao || gw.tokem || String(gw._id || ''),
            tokem: gw.tokem || ''
        };
    }

    function chaveGatewayLeitura(l) {
        return strId(l && l.id_gateway) ||
            ('loc:' + chaveLocal(l && l.id_nivel_loc1, l && l.id_nivel_loc2, l && l.id_nivel_loc3, l && l.id_nivel_loc4));
    }

    function filtrarLeiturasJanela(leiturasBrutas, janelaSeg, dataRef) {
        const lista = Array.isArray(leiturasBrutas) ? leiturasBrutas.slice() : [];
        if (!(janelaSeg > 0) || !dataRef) return lista;
        const fim = new Date(dataRef).getTime();
        const inicio = fim - (janelaSeg * 1000);
        return lista.filter(function (l) {
            const t = l && l.data_leitura ? new Date(l.data_leitura).getTime() : NaN;
            return Number.isFinite(t) && t >= inicio && t <= fim;
        });
    }

    /**
     * Avalia a guarda ao fechar a janela (lógica alinhada ao Aferidor):
     * - decisão apenas quando dataRef >= janela_fim
     * - placar em 3 critérios (qtd, média RSSI, melhor RSSI)
     * - gordura_percentual ao trocar campeão
     *
     * opts: { dataRef, idGatewayCampeao }
     */
    function avaliarGuarda(guarda, regra, opts) {
        opts = opts || {};
        const janelaSeg = numParam(regra && regra.janela_analise);
        const dataRef = opts.dataRef ? new Date(opts.dataRef) : new Date();
        const janelaInicio = (guarda && guarda.janela_inicio) || dataRef;
        const janelaFim = (guarda && guarda.janela_fim) || dataRef;
        const janelaFimMs = new Date(janelaFim).getTime();
        const dataRefMs = dataRef.getTime();

        const leiturasBrutas = Array.isArray(guarda && guarda.leituras) ? guarda.leituras : [];
        const limiar = limiarRssi(regra && regra.minima_rssi);

        const baseMetricas = {
            janela: {
                inicio: janelaInicio,
                fim: janelaFim,
                segundos: janelaSeg,
                leituras_brutas: leiturasBrutas.length,
                fechada: dataRefMs >= janelaFimMs
            },
            minima_rssi: {
                limite: limiar,
                ignorado: limiar == null
            },
            placar: {},
            gordura: {
                exigida: numParam(regra && regra.gordura_percentual),
                ignorado: numParam(regra && regra.gordura_percentual) <= 0
            }
        };

        if (dataRefMs < janelaFimMs) {
            const resto = Math.ceil((janelaFimMs - dataRefMs) / 1000);
            return {
                ok: false,
                motivo: `Aguardando fechamento da janela (${resto}s)`,
                metricas: baseMetricas,
                grupos: [],
                candidato: null,
                placar_pontos: 0
            };
        }

        const porGw = calcularMetricasPorGateway(leiturasBrutas, janelaInicio, janelaFim, regra);
        const idsGw = Object.keys(porGw);

        baseMetricas.leituras_consideradas = idsGw.reduce(function (acc, id) {
            return acc + porGw[id].qtd;
        }, 0);

        if (!idsGw.length) {
            return {
                ok: false,
                motivo: limiar != null
                    ? `Nenhuma leitura com RSSI >= ${limiar} dBm na janela`
                    : 'Nenhuma leitura válida na janela',
                metricas: baseMetricas,
                grupos: [],
                candidato: null,
                placar_pontos: 0
            };
        }

        const disputa = calcularVencedorDisputa(porGw);
        baseMetricas.placar = disputa.placar;
        baseMetricas.criterios = disputa.criterios;

        if (disputa.empate || !disputa.id_gateway) {
            return {
                ok: false,
                motivo: 'Empate na disputa da janela (placar dos 3 critérios)',
                metricas: baseMetricas,
                grupos: disputa.grupos,
                candidato: disputa.grupos[0] || null,
                empate: true,
                placar_pontos: 0
            };
        }

        const gord = aplicarGorduraDisputa(
            disputa,
            porGw,
            opts.idGatewayCampeao,
            regra && regra.gordura_percentual
        );
        baseMetricas.gordura = Object.assign(baseMetricas.gordura, {
            vantagens: gord.vantagens,
            ganhouPorGordura: gord.ganhouPorGordura,
            motivo: gord.motivoGordura,
            id_final: gord.id_gateway
        });

        const idFinal = strId(gord.id_gateway);
        if (!idFinal || !porGw[idFinal]) {
            return {
                ok: false,
                motivo: gord.motivoGordura || 'Sem vencedor após gordura',
                metricas: baseMetricas,
                grupos: disputa.grupos,
                candidato: null,
                ganhouPorGordura: gord.ganhouPorGordura,
                placar_pontos: 0
            };
        }

        const gwWin = porGw[idFinal];
        const candidato = {
            key: idFinal,
            id_gateway: idFinal,
            count: gwWin.qtd,
            melhor_rssi: gwWin.melhor_rssi,
            amostra: gwWin.amostra,
            leituras: gwWin.leituras,
            media: gwWin.media
        };

        const placarPontos = (disputa.placar[idFinal] && disputa.placar[idFinal].total) || 0;

        if (gord.ganhouPorGordura) {
            return {
                ok: false,
                motivo: gord.motivoGordura,
                metricas: baseMetricas,
                grupos: disputa.grupos,
                candidato: candidato,
                ganhouPorGordura: true,
                id_vencedor_janela: disputa.id_gateway,
                id_campeao_mantido: idFinal,
                placar_pontos: placarPontos
            };
        }

        return {
            ok: true,
            motivo: idsGw.length > 1
                ? 'Disputa resolvida na janela (placar + gordura)'
                : 'Janela fechada — gateway único',
            metricas: baseMetricas,
            grupos: disputa.grupos,
            candidato: candidato,
            disputa_multi_gateway: idsGw.length > 1,
            placar_pontos: placarPontos
        };
    }

    function montarNarrativaAfericao(ctx) {
        const itemNome = (ctx.item && (ctx.item.descricao || ctx.item.tag)) || ctx.tag || 'Tag';
        const gwLeitura = ctx.gatewayLeitura;
        const gwCamp = ctx.gatewayCampeao;
        const gwCand = ctx.gatewayCandidato;
        const m = ctx.metricas || {};
        const nome = function (g, fallback) {
            return (g && (g.descricao || g.tokem)) || fallback || 'gateway';
        };

        if (!gwCamp || !gwCand) {
            return ctx.motivo || 'Aguardando disputa entre gateways.';
        }

        const mesmo = strId(gwCamp._id) === strId(gwCand._id);
        const gord = m.gordura || {};
        const partes = [];

        if (ctx.motivo) partes.push(ctx.motivo);
        else if (mesmo) {
            partes.push(`${itemNome} permanece em ${nome(gwCamp)}.`);
        } else {
            partes.push(`${itemNome}: disputa entre ${nome(gwCamp)} e ${nome(gwCand)}.`);
            if (Number.isFinite(gwCand.melhor_rssi)) {
                partes.push(`Líder provisório ${nome(gwCand)} (melhor RSSI ${gwCand.melhor_rssi} dBm).`);
            }
        }

        if (gord.ganhouPorGordura && gord.motivo) {
            partes.push(gord.motivo);
        } else if (!gord.ignorado && gord.exigida > 0 && gord.vantagens) {
            const v = gord.vantagens;
            partes.push(
                `Gordura ${gord.exigida}%: vantagens qtd ${v.qtd != null ? v.qtd.toFixed(1) + '%' : '—'}, ` +
                `média ${v.media != null ? v.media.toFixed(1) + '%' : '—'}, ` +
                `melhor ${v.melhor != null ? v.melhor.toFixed(1) + '%' : '—'}.`
            );
        }

        if (m.janela && m.janela.fechada === false) {
            partes.push('Aguardando fechamento da janela de análise.');
        }

        if (ctx.applied && !mesmo) {
            partes.push(`${itemNome} foi assumido por ${nome(gwCand)}.`);
        }

        return partes.join(' ');
    }

    function montarPayloadAfericao(ctx) {
        const m = (ctx.avaliacao && ctx.avaliacao.metricas) || {};
        const tol = ctx.tolerancia || {};
        const regraDisp = ctx.regraDisputa;

        return {
            tipo: 'tracking_afericao',
            via: 'tracking',
            tag: ctx.tag,
            item: ctx.item ? {
                _id: ctx.item._id,
                descricao: ctx.item.descricao || '',
                tag: ctx.item.tag || ctx.tag
            } : { tag: ctx.tag },
            gateway_leitura: resumoGateway(ctx.gatewayLeitura),
            gateway_campeao: resumoGateway(ctx.gatewayCampeao),
            gateway_candidato: resumoGateway(ctx.gatewayCandidato) || (
                ctx.avaliacao && ctx.avaliacao.candidato
                    ? {
                        _id: ctx.avaliacao.candidato.id_gateway,
                        descricao: ctx.avaliacao.candidato.id_gateway,
                        melhor_rssi: ctx.avaliacao.candidato.melhor_rssi,
                        count: ctx.avaliacao.candidato.count,
                        media: ctx.avaliacao.candidato.media
                    }
                    : null
            ),
            desafiante: !!ctx.desafiante,
            regra: resumoRegra(regraDisp),
            precedencia: ctx.precedencia || 'leitura',
            janela: m.janela || null,
            leituras_consideradas: m.leituras_consideradas != null ? m.leituras_consideradas : null,
            minima_rssi: m.minima_rssi || null,
            placar: m.placar || null,
            criterios: m.criterios || null,
            gordura: m.gordura || {
                exigida: numParam(regraDisp && regraDisp.gordura_percentual),
                ignorado: numParam(regraDisp && regraDisp.gordura_percentual) <= 0
            },
            tolerancia_sem_leitura: {
                desde_ultima: tol.gap != null ? tol.gap : null,
                configurada: ctx.toleranciaSeg != null ? ctx.toleranciaSeg : numParam(regraDisp && regraDisp.tolerancia_sem_leitura),
                so_permanencia: !!tol.soPermanencia,
                troca_local: !!tol.trocaLocal,
                ignorado: !(ctx.toleranciaSeg > 0)
            },
            disputa: !!(ctx.avaliacao && (
                ctx.avaliacao.disputa_multi_gateway ||
                (ctx.avaliacao.grupos && ctx.avaliacao.grupos.length > 1)
            )),
            ganhou_por_gordura: !!(ctx.avaliacao && ctx.avaliacao.ganhouPorGordura),
            placar_pontos: ctx.avaliacao && ctx.avaliacao.placar_pontos,
            decisao: {
                ok: !!(ctx.avaliacao && ctx.avaliacao.ok),
                pending: !!ctx.pending,
                applied: !!ctx.applied,
                permanence: !!ctx.permanence,
                ignored: !!ctx.ignored,
                message: ctx.motivo || (ctx.avaliacao && ctx.avaliacao.motivo) || '',
                narrativa: ctx.narrativa || ''
            },
            data_leitura: ctx.dataLeitura || null,
            simulado: !!ctx.simulado
        };
    }

    /** Gateway do tokem da leitura (sem resolver tokem_associado). */
    async function buscarGatewayLeituraBruta(tokem) {
        const t = String(tokem || '').trim();
        if (!t) return null;
        return Gateway.findOne({ tokem: t, ativo: 1 });
    }

    /**
     * Socket imediato ao receber a leitura (antes de item, regra e disputa).
     * Usa o coletor que enviou o tokem, não o primário de tokem_associado.
     */
    async function emitirSocketLeituraBruta(req, body, dataLeitura, tag, tokemLeitura, gatewayLeitura) {
        try {
            const io = req.app.get('io');
            if (!io) return;
            const gw = gatewayLeitura || null;
            const payloadSocket = Object.assign({}, body || {}, {
                data_leitura: dataLeitura,
                via: 'tracking',
                tag: tag,
                tokem: tokemLeitura,
                tokem_leitura: tokemLeitura,
                id_gateway: gw && gw._id,
                id_gateway_leitura: gw && gw._id,
                rssi: body && body.rssi != null ? Number(body.rssi) : body && body.rssi
            });
            if (gw && gw._id) io.emit(gw._id, payloadSocket);
            if (gw && gw.id_conta) io.emit(gw.id_conta, payloadSocket);
        } catch (e) { /* ignore */ }
    }

    async function emitirSocketAfericao(req, gateway, body, afericao, dataLeitura) {
        try {
            const io = req.app.get('io');
            if (!io || !gateway) return;
            const payloadSocket = Object.assign({}, body || {}, {
                data_leitura: dataLeitura,
                via: 'tracking',
                id_gateway: gateway._id,
                id_tracking_regra: afericao && afericao.regra && afericao.regra._id,
                afericao: afericao
            });
            io.emit(gateway._id, payloadSocket);
            if (gateway.id_conta) io.emit(gateway.id_conta, payloadSocket);
            if (afericao) {
                io.emit('tracking_afericao:' + gateway.id_conta, afericao);
            }
        } catch (e) { /* ignore */ }
    }

    /**
     * Tolerância só no mesmo leitor (gateway) e mesmo local do registro atual:
     * - dentro do tempo → permanência no mesmo documento
     * - após gap → novo ciclo (entrada) no mesmo leitor/local
     * Troca de local ou de gateway → entrada (novo registro), não reescreve o ciclo anterior.
     */
    function resolverToleranciaVencedor({ ultimoRegistro, gatewayVencedorId, locVencedor, dataLeitura, toleranciaSeg }) {
        if (!ultimoRegistro || toleranciaSeg <= 0) {
            return { soPermanencia: false, forcarNovoCiclo: false, gap: null };
        }

        const refUltima =
            ultimoRegistro.data_permanecia ||
            ultimoRegistro.updatedAt ||
            ultimoRegistro.data_registro;
        const gap = diffSegundos(refUltima, dataLeitura);

        const mesmoGateway = strId(ultimoRegistro.id_gateway) === strId(gatewayVencedorId);
        const mesmoLocal = mesmoLocalReal(
            ultimoRegistro.id_nivel_loc1, ultimoRegistro.id_nivel_loc2,
            ultimoRegistro.id_nivel_loc3, ultimoRegistro.id_nivel_loc4,
            locVencedor.id_nivel_loc1, locVencedor.id_nivel_loc2,
            locVencedor.id_nivel_loc3, locVencedor.id_nivel_loc4
        );

        if (!mesmoLocal) {
            return { soPermanencia: false, forcarNovoCiclo: false, gap: gap, trocaLocal: true };
        }
        if (!mesmoGateway) {
            return { soPermanencia: false, forcarNovoCiclo: false, gap: gap, trocaGateway: true };
        }

        if (gap >= 0 && gap <= toleranciaSeg) {
            return { soPermanencia: true, forcarNovoCiclo: false, gap: gap };
        }
        if (gap > toleranciaSeg) {
            return { soPermanencia: false, forcarNovoCiclo: true, gap: gap };
        }
        return { soPermanencia: false, forcarNovoCiclo: false, gap: gap };
    }

    async function atualizarPermanencia({ gateway, item, tag, loc, leitura, dataLeitura, ultimoRegistro }) {
        ultimoRegistro.rssi = String(leitura.rssi != null ? leitura.rssi : ultimoRegistro.rssi);
        ultimoRegistro.bateria = leitura.bateria != null ? String(leitura.bateria) : ultimoRegistro.bateria;
        ultimoRegistro.temperatura = leitura.temperatura != null ? String(leitura.temperatura) : ultimoRegistro.temperatura;
        ultimoRegistro.data_permanecia = dataLeitura;
        ultimoRegistro.status = 'permanencia';
        ultimoRegistro.id_gateway = gateway._id;
        if (loc) {
            ultimoRegistro.id_nivel_loc1 = loc.id_nivel_loc1 || null;
            ultimoRegistro.id_nivel_loc2 = loc.id_nivel_loc2 || null;
            ultimoRegistro.id_nivel_loc3 = loc.id_nivel_loc3 || null;
            ultimoRegistro.id_nivel_loc4 = loc.id_nivel_loc4 || null;
        }
        await ultimoRegistro.save();

        item.status = 'ativo';
        if (loc) {
            item.id_nivel_loc1 = loc.id_nivel_loc1 || '';
            item.id_nivel_loc2 = loc.id_nivel_loc2 || '';
            item.id_nivel_loc3 = loc.id_nivel_loc3 || '';
            item.id_nivel_loc4 = loc.id_nivel_loc4 || '';
        }
        item.registro_atual = ultimoRegistro.toObject ? ultimoRegistro.toObject() : ultimoRegistro;
        await item.save();

        void posProcessamentoChegadaPosicao(
            ultimoRegistro.toObject ? ultimoRegistro.toObject() : ultimoRegistro,
            gateway,
            { logTag: '[tracking]' }
        ).catch(function (err) {
            console.error('[tracking] chegada posição (permanência):', err && err.message ? err.message : err);
        });

        return {
            status: 'permanencia',
            retorno: 'Permanência atualizada (dentro da tolerância)',
            registro: ultimoRegistro,
            novo: false
        };
    }

    async function aplicarLocalizacao({ gateway, item, tag, loc, leitura, dataLeitura, ultimoRegistro, forcarNovoCiclo, gapSegundos }) {
        if (!ultimoRegistro) {
            ultimoRegistro = await Registro.findOne({ tag, id_conta: gateway.id_conta })
                .sort({ createdAt: -1 })
                .limit(1);
        }

        const locPreenchida = temNivel(loc.id_nivel_loc1, loc.id_nivel_loc2, loc.id_nivel_loc3, loc.id_nivel_loc4);
        const itemTinhaLocal = temNivel(item.id_nivel_loc1, item.id_nivel_loc2, item.id_nivel_loc3, item.id_nivel_loc4);
        const ultimoTinhaLocal = !!(ultimoRegistro && temNivel(
            ultimoRegistro.id_nivel_loc1, ultimoRegistro.id_nivel_loc2,
            ultimoRegistro.id_nivel_loc3, ultimoRegistro.id_nivel_loc4
        ));

        // Compara com o registro atual (fonte da presença), não só com o item
        const mesmoLocal = ultimoRegistro
            ? mesmoLocalReal(
                ultimoRegistro.id_nivel_loc1, ultimoRegistro.id_nivel_loc2,
                ultimoRegistro.id_nivel_loc3, ultimoRegistro.id_nivel_loc4,
                loc.id_nivel_loc1, loc.id_nivel_loc2, loc.id_nivel_loc3, loc.id_nivel_loc4
            )
            : mesmoLocalReal(
                item.id_nivel_loc1, item.id_nivel_loc2, item.id_nivel_loc3, item.id_nivel_loc4,
                loc.id_nivel_loc1, loc.id_nivel_loc2, loc.id_nivel_loc3, loc.id_nivel_loc4
            );

        const mesmoGateway = !!(ultimoRegistro && strId(ultimoRegistro.id_gateway) === strId(gateway._id));

        /**
         * Status:
         * - permanencia → só atualização do MESMO ciclo no MESMO local e MESMO gateway
         * - entrada → 1ª presença no local, troca de local/leitor, ou novo ciclo após gap
         * - em_transito → leitura sem localização resolvida
         */
        let status = 'entrada';
        let retorno = 'Entrada registrada via tracking';

        if (!locPreenchida) {
            status = (itemTinhaLocal || ultimoTinhaLocal) ? 'em_transito' : 'permanencia_em_transito';
            retorno = (itemTinhaLocal || ultimoTinhaLocal)
                ? 'Localização não informada, em trânsito.'
                : 'O item já encontrava-se em trânsito';
        } else if (mesmoLocal && mesmoGateway && !forcarNovoCiclo && ultimoRegistro) {
            // Continua no mesmo ciclo no mesmo leitor
            return atualizarPermanencia({ gateway, item, tag, loc, leitura, dataLeitura, ultimoRegistro });
        } else if (mesmoLocal && forcarNovoCiclo) {
            status = 'entrada';
            retorno = gapSegundos != null
                ? `Novo ciclo de leitura (gap sem leitura: ${gapSegundos}s)`
                : 'Novo ciclo de leitura (mesmo local após gap)';
        } else if ((!mesmoLocal || !mesmoGateway) && locPreenchida) {
            // Troca de local/leitor ou 1ª localização → sempre ENTRADA (preserva histórico por leitor)
            status = 'entrada';
            retorno = (itemTinhaLocal || ultimoTinhaLocal)
                ? (!mesmoGateway && mesmoLocal
                    ? 'Entrada em novo leitor (mesmo endereço)'
                    : descricaoMovimento(item, loc))
                : 'Primeira entrada no local';
        }

        const novoRegistro = new Registro({
            _id: shortid.generate(),
            id_conta: gateway.id_conta,
            id_gateway: gateway._id,
            latitude: leitura.latitude || '',
            longitude: leitura.longitude || '',
            data_registro: dataLeitura,
            data_permanecia: dataLeitura,
            status: status,
            id_item: item._id,
            id_categoria: item.id_categoria || null,
            tag: tag,
            rssi: String(leitura.rssi != null ? leitura.rssi : ''),
            antena: leitura.antena != null ? String(leitura.antena) : '',
            bateria: leitura.bateria != null ? String(leitura.bateria) : '',
            temperatura: leitura.temperatura != null ? String(leitura.temperatura) : '',
            associados: [],
            id_nivel_loc1: loc.id_nivel_loc1 || null,
            id_nivel_loc2: loc.id_nivel_loc2 || null,
            id_nivel_loc3: loc.id_nivel_loc3 || null,
            id_nivel_loc4: loc.id_nivel_loc4 || null,
            id_nivel_loc1_final: loc.id_nivel_loc1_final || null,
            id_nivel_loc2_final: loc.id_nivel_loc2_final || null,
            id_nivel_loc3_final: loc.id_nivel_loc3_final || null,
            id_nivel_loc4_final: loc.id_nivel_loc4_final || null,
            interacoes: []
        });
        await novoRegistro.save();

        if (ultimoRegistro) {
            item.registro_anterior = ultimoRegistro.toObject
                ? ultimoRegistro.toObject()
                : ultimoRegistro;
        }
        item.status = 'ativo';
        // Em trânsito: limpa local; entrada: grava o local resolvido
        if (status === 'em_transito' || status === 'permanencia_em_transito') {
            item.id_nivel_loc1 = '';
            item.id_nivel_loc2 = '';
            item.id_nivel_loc3 = '';
            item.id_nivel_loc4 = '';
        } else {
            item.id_nivel_loc1 = loc.id_nivel_loc1 || '';
            item.id_nivel_loc2 = loc.id_nivel_loc2 || '';
            item.id_nivel_loc3 = loc.id_nivel_loc3 || '';
            item.id_nivel_loc4 = loc.id_nivel_loc4 || '';
        }
        item.registro_atual = novoRegistro.toObject ? novoRegistro.toObject() : novoRegistro;
        await item.save();

        void posProcessamentoNovoRegistro(novoRegistro, gateway, {
            logTag: '[tracking]',
            fireAndForgetAssociacao: true
        });

        // Entrada confirmada: se for 1ª etapa do fluxo, busca SEQUENCE na Sepioo → vinculos_device.descricao
        if (status === 'entrada' && locPreenchida) {
            void sincronizarSequenceItemNaPrimeiraEtapa(item, loc, { logTag: '[tracking]' })
                .catch(function (err) {
                    console.error(
                        '[tracking] sequence Sepioo:',
                        err && err.message ? err.message : err
                    );
                });
        }

        return {
            status,
            retorno,
            registro: novoRegistro,
            novo: true,
            ciclo: !!(forcarNovoCiclo || ((!mesmoLocal || !mesmoGateway) && locPreenchida))
        };
    }

    /**
     * Processa uma única leitura de tracking.
     * opts.simular = true → mesma decisão, sem gravar guarda/movimento.
     */
    async function processarLeituraTracking(body, req, opts) {
        body = body || {};
        opts = opts || {};
        const simular = !!(opts.simular || body.simular);
        const tokem = strId(body.tokem);
        let tag = formatarTagLeitura(body.tag);

        if (!tokem || !tag) {
            return {
                success: false,
                ignored: true,
                message: 'Informe tokem e tag.',
                tag: tag || null,
                tokem: tokem || null
            };
        }

        const dataLeitura = parseDataLeituraBrasil(body.data_leitura);
        const rssiNum = Number(body.rssi);

        if (!simular) {
            const gatewayLeituraBruta = await buscarGatewayLeituraBruta(tokem);
            await emitirSocketLeituraBruta(req, body, dataLeitura, tag, tokem, gatewayLeituraBruta);
        }

        const gateway = await resolverGatewayPorTokem(tokem);
        if (!gateway) {
            return {
                success: true,
                ignored: true,
                message: `Gateway ${tokem} não cadastrado/ativo`,
                tag, tokem
            };
        }

        let item = await Item.findOne({ tag, id_conta: gateway.id_conta });
        if (!item) {
            return {
                success: true,
                ignored: true,
                message: `Item ${tag} não cadastrado na conta`,
                tag, tokem
            };
        }
        // Garante que nunca vincula item de outra conta (tag duplicada entre contas)
        if (strId(item.id_conta) !== strId(gateway.id_conta)) {
            return {
                success: true,
                ignored: true,
                message: `Item ${tag} não pertence à conta do gateway`,
                tag, tokem
            };
        }
        if (item.tag_secundaria) {
            tag = formatarTagLeitura(item.tag_secundaria);
            const primario = await Item.findOne({ tag, id_conta: gateway.id_conta });
            if (!primario || strId(primario.id_conta) !== strId(gateway.id_conta)) {
                return {
                    success: true,
                    ignored: true,
                    message: `Item primário ${tag} não cadastrado na conta`,
                    tag, tokem
                };
            }
            item = primario;
        }

        if (!gateway.id_tracking_regra) {
            return {
                success: true,
                ignored: true,
                message: `Gateway ${gateway.tokem} sem regra de tracking vinculada`,
                tag, tokem
            };
        }

        // Regra do gateway que está lendo (desafiante ou keep-alive)
        const regraLeitura = await TrackingRegra.findOne({
            _id: gateway.id_tracking_regra,
            ativo: 1
        });
        if (!regraLeitura) {
            return {
                success: true,
                ignored: true,
                message: `Regra de tracking ${gateway.id_tracking_regra} não encontrada/ativa`,
                tag, tokem
            };
        }
        if (regraLeitura.id_conta && strId(regraLeitura.id_conta) !== strId(gateway.id_conta)) {
            return {
                success: true,
                ignored: true,
                message: `Regra de tracking ${gateway.id_tracking_regra} não pertence à conta do gateway`,
                tag, tokem
            };
        }

        const loc = resolverLocalizacao(body, gateway);

        const ultimoRegistro = await Registro.findOne({ tag, id_conta: gateway.id_conta })
            .sort({ createdAt: -1 })
            .limit(1);

        let gatewayCampeao = null;
        const stCampeaoMem = obterEstadoDisputa(gateway.id_conta, tag);
        if (stCampeaoMem.id_gateway_campeao) {
            gatewayCampeao = await Gateway.findOne({ _id: stCampeaoMem.id_gateway_campeao, ativo: 1 });
        }
        if (!gatewayCampeao && ultimoRegistro && ultimoRegistro.id_gateway) {
            gatewayCampeao = await Gateway.findOne({ _id: ultimoRegistro.id_gateway, ativo: 1 });
            if (gatewayCampeao && !stCampeaoMem.id_gateway_campeao) {
                stCampeaoMem.id_gateway_campeao = gatewayCampeao._id;
            }
        }

        const desafiante = !!(gatewayCampeao && strId(gatewayCampeao._id) !== strId(gateway._id));
        /** Disputa e filtros usam a regra vinculada ao gateway que está lendo. */
        const regraDisputa = regraLeitura;
        const precedencia = desafiante ? 'desafiante' : 'leitura';

        const janelaSeg = numParam(regraDisputa.janela_analise);
        const toleranciaSeg = numParam(regraDisputa.tolerancia_sem_leitura);
        const limiarRssiRegra = limiarRssi(regraDisputa.minima_rssi);
        const agora = dataLeitura.getTime();

        async function finalizar(resposta, extraAfericao) {
            extraAfericao = extraAfericao || {};
            const candidatoGw = extraAfericao.gatewayCandidato ||
                (extraAfericao.avaliacao && extraAfericao.avaliacao.candidato
                    ? { _id: extraAfericao.avaliacao.candidato.id_gateway, descricao: extraAfericao.avaliacao.candidato.id_gateway, melhor_rssi: extraAfericao.avaliacao.candidato.melhor_rssi, count: extraAfericao.avaliacao.candidato.count }
                    : gateway);

            const narrativa = montarNarrativaAfericao({
                tag,
                item,
                gatewayLeitura: gateway,
                gatewayCampeao: gatewayCampeao || gateway,
                gatewayCandidato: candidatoGw,
                metricas: extraAfericao.avaliacao && extraAfericao.avaliacao.metricas,
                motivo: resposta.message,
                applied: resposta.applied,
                avaliacao: extraAfericao.avaliacao
            });

            const afericao = montarPayloadAfericao({
                tag,
                item,
                gatewayLeitura: gateway,
                gatewayCampeao: gatewayCampeao,
                gatewayCandidato: candidatoGw,
                desafiante,
                regraDisputa,
                precedencia,
                avaliacao: extraAfericao.avaliacao,
                tolerancia: extraAfericao.tolerancia,
                toleranciaSeg,
                pending: resposta.pending,
                applied: resposta.applied,
                permanence: resposta.permanence,
                ignored: resposta.ignored,
                motivo: resposta.message,
                narrativa,
                dataLeitura,
                simulado: simular
            });

            resposta.afericao = afericao;
            resposta.simulado = simular;
            // Socket da leitura bruta já foi emitido ao início do processamento (emitirSocketLeituraBruta).
            return resposta;
        }

        if (limiarRssiRegra != null && !rssiAtendeMinimo(rssiNum, regraDisputa)) {
            return finalizar({
                success: true,
                ignored: true,
                message: `Leitura ignorada por RSSI (${rssiNum} dBm < mínimo ${limiarRssiRegra} dBm)`,
                rssi: rssiNum,
                minima_rssi_param: regraDisputa.minima_rssi,
                limiar_rssi: limiarRssiRegra,
                regra: resumoRegra(regraDisputa),
                tag, tokem
            }, {
                avaliacao: {
                    ok: false,
                    motivo: `RSSI abaixo do mínimo`,
                    metricas: {
                        janela: { inicio: dataLeitura, fim: dataLeitura, segundos: janelaSeg, leituras_brutas: 1, fechada: true },
                        minima_rssi: { limite: limiarRssiRegra, atende: false, ignorado: false, usado: rssiNum },
                        leituras_consideradas: 0
                    }
                }
            });
        }

        const leituraDoc = {
            data_leitura: dataLeitura,
            rssi: Number.isFinite(rssiNum) ? rssiNum : null,
            antena: body.antena != null ? String(body.antena) : '',
            tokem: tokem,
            id_gateway: gateway._id,
            bateria: body.bateria != null ? String(body.bateria) : '',
            temperatura: body.temperatura != null ? String(body.temperatura) : '',
            latitude: body.latitude != null ? String(body.latitude) : '',
            longitude: body.longitude != null ? String(body.longitude) : '',
            id_nivel_loc1: loc.id_nivel_loc1,
            id_nivel_loc2: loc.id_nivel_loc2,
            id_nivel_loc3: loc.id_nivel_loc3,
            id_nivel_loc4: loc.id_nivel_loc4,
            id_nivel_loc1_final: loc.id_nivel_loc1_final,
            id_nivel_loc2_final: loc.id_nivel_loc2_final,
            id_nivel_loc3_final: loc.id_nivel_loc3_final,
            id_nivel_loc4_final: loc.id_nivel_loc4_final
        };

        /**
         * Keep-alive rápido: só sem janela de disputa (janela 0).
         * Com janela > 0, TODAS as leituras passam pela guarda (como no Aferidor).
         */
        if (janelaSeg <= 0 && toleranciaSeg > 0 && ultimoRegistro) {
            const refUltima =
                ultimoRegistro.data_permanecia ||
                ultimoRegistro.updatedAt ||
                ultimoRegistro.data_registro;
            const gap = diffSegundos(refUltima, dataLeitura);
            const mesmoGateway = strId(ultimoRegistro.id_gateway) === strId(gateway._id);
            const mesmoLocal = mesmoLocalReal(
                ultimoRegistro.id_nivel_loc1, ultimoRegistro.id_nivel_loc2,
                ultimoRegistro.id_nivel_loc3, ultimoRegistro.id_nivel_loc4,
                loc.id_nivel_loc1, loc.id_nivel_loc2, loc.id_nivel_loc3, loc.id_nivel_loc4
            );

            if (mesmoGateway && mesmoLocal && gap >= 0 && gap <= toleranciaSeg) {
                let aplicado = { retorno: 'Permanência (simulado)', status: 'permanencia', registro: ultimoRegistro };
                if (!simular) {
                    aplicado = await atualizarPermanencia({
                        gateway, item, tag, loc, leitura: leituraDoc, dataLeitura, ultimoRegistro
                    });
                }
                return finalizar({
                    success: true,
                    ignored: false,
                    applied: !simular,
                    permanence: true,
                    message: simular ? 'Simulação: permanência dentro da tolerância' : aplicado.retorno,
                    status: aplicado.status,
                    gap_segundos: gap,
                    tolerancia_segundos: toleranciaSeg,
                    id_registro: aplicado.registro && aplicado.registro._id,
                    regra: resumoRegra(regraDisputa),
                    tag, tokem
                }, {
                    tolerancia: { soPermanencia: true, gap: gap },
                    gatewayCandidato: gateway
                });
            }
        }

        // Sem janela → aplica direto (com confirmação de 2 vitórias em troca)
        if (janelaSeg <= 0) {
            const stSemJanela = obterEstadoDisputa(gateway.id_conta, tag);
            stSemJanela.id_tracking_regra = regraDisputa._id;

            const tol = resolverToleranciaVencedor({
                ultimoRegistro,
                gatewayVencedorId: gateway._id,
                locVencedor: loc,
                dataLeitura,
                toleranciaSeg
            });

            if (tol.soPermanencia) {
                resetConfirmacaoTroca(stSemJanela);
                let aplicado = { retorno: 'Permanência (simulado)', status: 'permanencia', registro: ultimoRegistro };
                if (!simular) {
                    aplicado = await atualizarPermanencia({
                        gateway, item, tag, loc, leitura: leituraDoc, dataLeitura, ultimoRegistro
                    });
                }
                return finalizar({
                    success: true,
                    ignored: false,
                    applied: !simular,
                    permanence: true,
                    message: simular ? 'Simulação: permanência' : aplicado.retorno,
                    status: aplicado.status,
                    gap_segundos: tol.gap,
                    tolerancia_segundos: toleranciaSeg,
                    id_registro: aplicado.registro && aplicado.registro._id,
                    regra: resumoRegra(regraDisputa),
                    tag, tokem
                }, {
                    tolerancia: tol,
                    gatewayCandidato: gateway
                });
            }

            const precisaTroca = !!(tol.trocaLocal || tol.trocaGateway);
            const exigenciaSemJanela = await resolverExigenciaTroca({
                regraBase: regraDisputa,
                gatewayVencedor: gateway,
                gatewayCampeao: gatewayCampeao
            });
            const confTroca = registrarVitoriaDesafiante(
                stSemJanela,
                gateway._id,
                precisaTroca,
                exigenciaSemJanela.exigidas
            );

            if (precisaTroca && confTroca.aguardando) {
                const locAtual = locFromUltimoRegistro(ultimoRegistro);
                let gatewayAtual = gatewayCampeao;
                if (!gatewayAtual || strId(gatewayAtual._id) !== strId(ultimoRegistro && ultimoRegistro.id_gateway)) {
                    if (ultimoRegistro && ultimoRegistro.id_gateway) {
                        gatewayAtual = await Gateway.findOne({ _id: ultimoRegistro.id_gateway, ativo: 1 });
                    }
                }
                if (!gatewayAtual) gatewayAtual = gateway;

                const msgAguarda =
                    `Troca pendente (${confTroca.vitorias}/${confTroca.exigidas} vitórias do desafiante); permanência no registro atual`;

                let aplicado = {
                    retorno: msgAguarda,
                    status: 'permanencia',
                    registro: ultimoRegistro,
                    novo: false
                };
                if (!simular && ultimoRegistro && gatewayAtual) {
                    aplicado = await atualizarPermanencia({
                        gateway: gatewayAtual,
                        item,
                        tag,
                        loc: locAtual,
                        leitura: leituraDoc,
                        dataLeitura,
                        ultimoRegistro
                    });
                    aplicado.retorno = msgAguarda;
                }

                return finalizar({
                    success: true,
                    ignored: false,
                    applied: !simular,
                    permanence: true,
                    troca_pendente: true,
                    confirmacao_troca: confTroca,
                    message: simular ? 'Simulação: ' + msgAguarda : aplicado.retorno,
                    status: aplicado.status,
                    gap_segundos: tol.gap,
                    tolerancia_segundos: toleranciaSeg,
                    id_registro: aplicado.registro && aplicado.registro._id,
                    regra: resumoRegra(regraDisputa),
                    tag, tokem
                }, {
                    tolerancia: tol,
                    gatewayCandidato: gateway
                });
            }

            let aplicado = { retorno: 'Entrada (simulado)', status: 'entrada', registro: null, ciclo: true };
            if (!simular) {
                aplicado = await aplicarLocalizacao({
                    gateway, item, tag, loc, leitura: leituraDoc, dataLeitura, ultimoRegistro,
                    forcarNovoCiclo: !!tol.forcarNovoCiclo,
                    gapSegundos: tol.gap
                });
            }

            return finalizar({
                success: true,
                ignored: false,
                applied: !simular,
                ciclo: !!aplicado.ciclo,
                confirmacao_troca: confTroca,
                message: simular ? 'Simulação: aplicaria localização' : aplicado.retorno,
                status: aplicado.status,
                gap_segundos: tol.gap,
                id_registro: aplicado.registro && aplicado.registro._id,
                regra: resumoRegra(regraDisputa),
                tag, tokem
            }, {
                tolerancia: tol,
                gatewayCandidato: gateway
            });
        }

        // --- Disputa na janela (memória + fechamento no relógio, como o Aferidor) ---
        const st = obterEstadoDisputa(gateway.id_conta, tag);
        st.id_tracking_regra = regraDisputa._id;
        if (gatewayCampeao && gatewayCampeao._id && !st.id_gateway_campeao) {
            st.id_gateway_campeao = gatewayCampeao._id;
        }

        const paramsJanela = {
            regra: regraDisputa,
            item: item,
            tag: tag,
            ultimoRegistro: ultimoRegistro,
            gatewayCampeao: gatewayCampeao,
            gatewayLeitura: gateway,
            dataLeitura: dataLeitura,
            simular: simular,
            leituraDoc: leituraDoc
        };

        await rotacionarJanelasVencidas(st, paramsJanela);

        if (!st.janela_inicio) {
            abrirJanelaEstado(st, dataLeitura, janelaSeg);
        }

        st.leituras.push(leituraDoc);
        trimLeiturasMemoria(st);

        const dataMs = dataLeitura.getTime();
        let fechamento = null;
        if (st.janela_fim && dataMs >= new Date(st.janela_fim).getTime()) {
            fechamento = await fecharJanelaDisputaMemoria(st, paramsJanela);
        }

        const idCampeaoMemo = st.id_gateway_campeao || (gatewayCampeao && gatewayCampeao._id);
        const leiturasNaJanelaAtual = leiturasNaJanelaFechada(st, st.janela_inicio, st.janela_fim);
        const avaliacao = avaliarGuarda({
            leituras: leiturasNaJanelaAtual,
            janela_inicio: st.janela_inicio,
            janela_fim: st.janela_fim
        }, regraDisputa, {
            dataRef: dataLeitura,
            idGatewayCampeao: idCampeaoMemo
        });

        const janelaMetricas = avaliacao.metricas && avaliacao.metricas.janela;
        let gatewayCandidatoResumo = gateway;
        if (avaliacao.candidato && avaliacao.candidato.id_gateway) {
            if (strId(avaliacao.candidato.id_gateway) === strId(gateway._id)) {
                gatewayCandidatoResumo = Object.assign({}, resumoGateway(gateway), {
                    melhor_rssi: avaliacao.candidato.melhor_rssi,
                    count: avaliacao.candidato.count,
                    media: avaliacao.candidato.media
                });
            } else {
                const gwCand = await Gateway.findOne({ _id: avaliacao.candidato.id_gateway });
                gatewayCandidatoResumo = Object.assign({}, resumoGateway(gwCand) || { _id: avaliacao.candidato.id_gateway }, {
                    melhor_rssi: avaliacao.candidato.melhor_rssi,
                    count: avaliacao.candidato.count,
                    media: avaliacao.candidato.media
                });
            }
        }

        const memoriaResumo = {
            via: 'memoria',
            leituras_total: st.leituras.length,
            leituras_janela_atual: leiturasNaJanelaAtual.length,
            placar_pontos: avaliacao.placar_pontos || 0,
            janela_inicio: (janelaMetricas && janelaMetricas.inicio) || st.janela_inicio,
            janela_fim: (janelaMetricas && janelaMetricas.fim) || st.janela_fim,
            id_gateway_campeao: st.id_gateway_campeao || null,
            melhor_rssi: avaliacao.candidato ? avaliacao.candidato.melhor_rssi : null,
            id_gateway_vencedor_janela: avaliacao.candidato ? avaliacao.candidato.id_gateway : null
        };

        if (fechamento && fechamento.fechou) {
            const avF = fechamento.avaliacao || avaliacao;
            const gwCand = fechamento.gatewayAplicar || gatewayCandidatoResumo;

            if (fechamento.applied) {
                return finalizar({
                    success: true,
                    ignored: false,
                    applied: true,
                    permanence: !!fechamento.permanence,
                    ciclo: !!fechamento.ciclo,
                    message: (fechamento.aplicado && fechamento.aplicado.retorno) || avF.motivo,
                    status: fechamento.aplicado && fechamento.aplicado.status,
                    gap_segundos: fechamento.tolerancia && fechamento.tolerancia.gap,
                    tolerancia_segundos: toleranciaSeg,
                    id_registro: fechamento.aplicado && fechamento.aplicado.registro && fechamento.aplicado.registro._id,
                    memoria: memoriaResumo,
                    regra: resumoRegra(regraDisputa),
                    tag, tokem
                }, {
                    avaliacao: avF,
                    tolerancia: fechamento.tolerancia,
                    gatewayCandidato: gwCand
                });
            }

            return finalizar({
                success: true,
                ignored: false,
                pending: !!fechamento.pending,
                message: avF.motivo || 'Janela fechada',
                memoria: memoriaResumo,
                regra: resumoRegra(regraDisputa),
                tag, tokem
            }, {
                avaliacao: avF,
                gatewayCandidato: gatewayCandidatoResumo
            });
        }

        return finalizar({
            success: true,
            ignored: false,
            pending: true,
            message: avaliacao.motivo || 'Aguardando fechamento da janela de análise',
            memoria: memoriaResumo,
            regra: resumoRegra(regraDisputa),
            tag, tokem
        }, {
            avaliacao,
            gatewayCandidato: gatewayCandidatoResumo
        });
    }

    async function processarListaTracking(raw, req, opts) {
        opts = opts || {};
        const isArray = Array.isArray(raw);
        const lista = isArray
            ? raw
            : (raw && typeof raw === 'object' ? [raw] : []);

        if (!lista.length) {
            return {
                statusCode: 400,
                body: {
                    success: false,
                    message: 'Envie um objeto ou um array de leituras.'
                }
            };
        }

        const results = [];
        for (var i = 0; i < lista.length; i++) {
            const itemBody = lista[i];
            if (!itemBody || typeof itemBody !== 'object' || Array.isArray(itemBody)) {
                results.push({
                    success: false,
                    ignored: true,
                    message: 'Item inválido no array (esperado objeto).',
                    index: i
                });
                continue;
            }
            const r = await processarLeituraTracking(itemBody, req, opts);
            r.index = i;
            results.push(r);
        }

        if (!isArray) {
            const r = results[0];
            const statusCode = (r && r.success === false && r.message === 'Informe tokem e tag.') ? 400 : 200;
            return { statusCode, body: r };
        }

        return {
            statusCode: 200,
            body: {
                success: true,
                total: results.length,
                applied: results.filter(function (r) { return r.applied; }).length,
                pending: results.filter(function (r) { return r.pending; }).length,
                ignored: results.filter(function (r) { return r.ignored; }).length,
                simulado: !!opts.simular,
                results: results
            }
        };
    }

    app.post('/_bd/tracking_bkp', async (req, res) => {
        try {
            const out = await processarListaTracking(req.body, req, { simular: false });
            return res.status(out.statusCode).json(out.body);
        } catch (err) {
            console.error('[tracking] erro:', err);
            return res.status(500).json({
                success: false,
                message: 'Erro ao processar tracking',
                error: err && err.message
            });
        }
    });

    /**
     * Mesma lógica de decisão, sem registrar movimentação / alterar guarda.
     * Útil para o Aferidor reavaliar leituras.
     */
    app.post('/_bd/tracking/simular', async (req, res) => {
        try {
            const out = await processarListaTracking(req.body, req, { simular: true });
            return res.status(out.statusCode).json(out.body);
        } catch (err) {
            console.error('[tracking/simular] erro:', err);
            return res.status(500).json({
                success: false,
                message: 'Erro ao simular tracking',
                error: err && err.message
            });
        }
    });

    /**
     * Rota paralela de testes: tracking guiado pelo TrackingFluxo da categoria.
     * - Aceita só gateways cujo endereço bate com alguma etapa do fluxo
     * - Descarta RSSI pior que gateway.intervalo_reg_rssi (80 → limiar -80)
     * - Ciclo/permanência usa gateway.intervalo_ausencia em segundos
     * Não altera /_bd/tracking.
     */
    app.post('/_bd/tracking', async (req, res) => {
        const TrackingFluxo = require('../models/trackingfluxo');

        function fluxoAtivoLocal(f) {
            if (!f) return false;
            const a = f.ativo;
            return a === 1 || a === '1' || a === true || a === 'ativo' || a === 'sim';
        }

        /** Etapa casa com gateway se todos os níveis preenchidos na etapa coincidem. */
        function gatewayBateEtapa(gateway, etapa) {
            if (!gateway || !etapa) return false;
            const niveis = ['id_nivel_loc1', 'id_nivel_loc2', 'id_nivel_loc3', 'id_nivel_loc4'];
            let definiu = false;
            for (let i = 0; i < niveis.length; i++) {
                const esperado = strId(etapa[niveis[i]]);
                if (!esperado) continue;
                definiu = true;
                if (strId(gateway[niveis[i]]) !== esperado) return false;
            }
            return definiu;
        }

        function limiarRssiGateway(intervaloRegRssi) {
            const n = numParam(intervaloRegRssi);
            if (n === 0) return null;
            return n > 0 ? -n : n;
        }

        async function processarUmaLeituraFluxo(body) {
            body = body || {};
            const tokem = strId(body.tokem);
            let tag = formatarTagLeitura(body.tag);

            if (!tokem || !tag) {
                return {
                    success: false,
                    ignored: true,
                    message: 'Informe tokem e tag.',
                    tag: tag || null,
                    tokem: tokem || null
                };
            }

            const dataLeitura = parseDataLeituraBrasil(body.data_leitura);
            const rssiNum = Number(body.rssi);

            const gateway = await resolverGatewayPorTokem(tokem);
            if (!gateway) {
                return {
                    success: true,
                    ignored: true,
                    message: 'Gateway não cadastrado/ativo',
                    tag,
                    tokem
                };
            }

            // Atualiza dados do gateway: última leitura de tag + RSSI
            try {
                const valorRssi = String(
                    Number.isFinite(rssiNum) ? rssiNum : (body.rssi != null ? body.rssi : '')
                );
                const updLeitura = await Gateway.updateOne(
                    { _id: gateway._id, 'dados.descricao': 'leitura_tag' },
                    {
                        $set: {
                            'dados.$.valor': valorRssi,
                            'dados.$.data': dataLeitura,
                            registro_leitura: dataLeitura
                        }
                    }
                );
                const bateu = (updLeitura.matchedCount || updLeitura.n || 0) > 0;
                if (!bateu) {
                    await Gateway.updateOne(
                        { _id: gateway._id },
                        {
                            $set: { registro_leitura: dataLeitura },
                            $push: {
                                dados: {
                                    _id: shortid.generate(),
                                    data: dataLeitura,
                                    descricao: 'leitura_tag',
                                    valor: valorRssi
                                }
                            }
                        }
                    );
                }

                // Socket como no tracking_bkp: id do dispositivo + id_conta
                const io = req.app.get('io');
                if (io) {
                    const payloadSocket = Object.assign({}, body || {}, {
                        data_leitura: dataLeitura,
                        via: 'tracking',
                        tag: tag,
                        tokem: tokem,
                        tokem_leitura: tokem,
                        id_gateway: gateway._id,
                        id_gateway_leitura: gateway._id,
                        id_dispositivo: gateway._id,
                        id_conta: gateway.id_conta,
                        rssi: Number.isFinite(rssiNum) ? rssiNum : body.rssi
                    });
                    if (gateway._id) io.emit(gateway._id, payloadSocket);
                    if (gateway.id_conta) io.emit(gateway.id_conta, payloadSocket);
                }
            } catch (eDados) {
                console.error('[tracking_fluxo] dados leitura_tag:', eDados && eDados.message);
            }

            const limiar = limiarRssiGateway(gateway.intervalo_reg_rssi);
            if (limiar != null) {
                if (!Number.isFinite(rssiNum) || rssiNum < limiar) {
                    return {
                        success: true,
                        ignored: true,
                        message: 'Leitura ignorada por RSSI (intervalo_reg_rssi do gateway)',
                        rssi: rssiNum,
                        limiar_rssi: limiar,
                        intervalo_reg_rssi: gateway.intervalo_reg_rssi,
                        tag,
                        tokem,
                        id_gateway: gateway._id
                    };
                }
            }

            let item = await Item.findOne({ tag, id_conta: gateway.id_conta });
            if (!item) {
                return {
                    success: true,
                    ignored: true,
                    message: 'Item não cadastrado na conta',
                    tag,
                    tokem,
                    id_gateway: gateway._id
                };
            }
            if (strId(item.id_conta) !== strId(gateway.id_conta)) {
                return {
                    success: true,
                    ignored: true,
                    message: 'Item não pertence à conta do gateway',
                    tag,
                    tokem
                };
            }
            if (item.tag_secundaria) {
                tag = formatarTagLeitura(item.tag_secundaria);
                const primario = await Item.findOne({ tag, id_conta: gateway.id_conta });
                if (!primario || strId(primario.id_conta) !== strId(gateway.id_conta)) {
                    return {
                        success: true,
                        ignored: true,
                        message: 'Item primário não cadastrado na conta',
                        tag,
                        tokem
                    };
                }
                item = primario;
            }

            // Fluxo opcional: sem fluxo ativo, ainda endereça no local do gateway
            let fluxo = null;
            if (item.id_categoria) {
                const fluxos = await TrackingFluxo.find({
                    id_conta: gateway.id_conta,
                    id_categoria: item.id_categoria
                }).lean();
                const fluxosAtivos = (fluxos || []).filter(fluxoAtivoLocal);
                fluxo = fluxosAtivos[0] || null;
                if (fluxo && (!Array.isArray(fluxo.etapas) || !fluxo.etapas.length)) {
                    fluxo = null;
                }
            }

            if (fluxo) {
                const etapaOk = fluxo.etapas.some(function (et) {
                    return gatewayBateEtapa(gateway, et);
                });
                if (!etapaOk) {
                    return {
                        success: true,
                        ignored: true,
                        message: 'Gateway fora dos endereços do TrackingFluxo da categoria',
                        tag,
                        tokem,
                        id_gateway: gateway._id,
                        id_fluxo: fluxo._id,
                        id_categoria: item.id_categoria
                    };
                }
            }

            const loc = resolverLocalizacao(body, gateway);
            const ultimoRegistro = await Registro.findOne({ tag, id_conta: gateway.id_conta })
                .sort({ createdAt: -1 })
                .limit(1);

            const ausenciaSeg = numParam(gateway.intervalo_ausencia);
            const tol = resolverToleranciaVencedor({
                ultimoRegistro,
                gatewayVencedorId: gateway._id,
                locVencedor: loc,
                dataLeitura,
                toleranciaSeg: ausenciaSeg
            });

            const leituraDoc = {
                data_leitura: dataLeitura,
                rssi: Number.isFinite(rssiNum) ? rssiNum : null,
                antena: body.antena != null ? String(body.antena) : '',
                tokem: tokem,
                id_gateway: gateway._id,
                bateria: body.bateria != null ? String(body.bateria) : '',
                temperatura: body.temperatura != null ? String(body.temperatura) : '',
                latitude: body.latitude != null ? String(body.latitude) : '',
                longitude: body.longitude != null ? String(body.longitude) : '',
                id_nivel_loc1: loc.id_nivel_loc1,
                id_nivel_loc2: loc.id_nivel_loc2,
                id_nivel_loc3: loc.id_nivel_loc3,
                id_nivel_loc4: loc.id_nivel_loc4,
                id_nivel_loc1_final: loc.id_nivel_loc1_final,
                id_nivel_loc2_final: loc.id_nivel_loc2_final,
                id_nivel_loc3_final: loc.id_nivel_loc3_final,
                id_nivel_loc4_final: loc.id_nivel_loc4_final
            };

            let aplicado;
            if (tol.soPermanencia) {
                aplicado = await atualizarPermanencia({
                    gateway,
                    item,
                    tag,
                    loc,
                    leitura: leituraDoc,
                    dataLeitura,
                    ultimoRegistro
                });
            } else {
                aplicado = await aplicarLocalizacao({
                    gateway,
                    item,
                    tag,
                    loc,
                    leitura: leituraDoc,
                    dataLeitura,
                    ultimoRegistro,
                    forcarNovoCiclo: !!tol.forcarNovoCiclo,
                    gapSegundos: tol.gap
                });
            }

            // Board de rastreamento só com fluxo ativo
            if (fluxo) {
                void sincronizarRastreamentoPorTag({
                    idConta: gateway.id_conta,
                    tag: tag,
                    janelaHoras: 48
                }).catch(function (errSync) {
                    console.error(
                        '[tracking] sync rastreamento:',
                        errSync && errSync.message ? errSync.message : errSync
                    );
                });
            }

            return {
                success: true,
                ignored: false,
                applied: true,
                permanence: !!(aplicado && aplicado.status === 'permanencia'),
                message: aplicado && aplicado.retorno,
                status: aplicado && aplicado.status,
                novo: !!(aplicado && aplicado.novo),
                ciclo: !!(aplicado && aplicado.ciclo) || !!tol.forcarNovoCiclo,
                gap_segundos: tol.gap,
                intervalo_ausencia: ausenciaSeg,
                limiar_rssi: limiar,
                via_fluxo: !!fluxo,
                id_fluxo: fluxo ? fluxo._id : null,
                fluxo_descricao: fluxo ? (fluxo.descricao || '') : '',
                id_gateway: gateway._id,
                id_item: item._id,
                id_categoria: item.id_categoria || null,
                tag,
                tokem,
                registro: aplicado && aplicado.registro
                    ? {
                        _id: aplicado.registro._id,
                        status: aplicado.registro.status,
                        data_registro: aplicado.registro.data_registro,
                        data_permanecia: aplicado.registro.data_permanecia,
                        id_gateway: aplicado.registro.id_gateway
                    }
                    : null
            };
        }

        try {
            const raw = req.body;
            const isArray = Array.isArray(raw);
            const lista = isArray
                ? raw
                : (raw && typeof raw === 'object' ? [raw] : []);

            if (!lista.length) {
                return res.status(400).json({
                    success: false,
                    message: 'Envie um objeto ou um array de leituras.'
                });
            }

            const results = [];
            for (let i = 0; i < lista.length; i++) {
                const itemBody = lista[i];
                if (!itemBody || typeof itemBody !== 'object' || Array.isArray(itemBody)) {
                    results.push({
                        success: false,
                        ignored: true,
                        message: 'Item inválido no array (esperado objeto).',
                        index: i
                    });
                    continue;
                }
                const r = await processarUmaLeituraFluxo(itemBody);
                r.index = i;
                results.push(r);
            }

            if (!isArray) {
                const r = results[0];
                const statusCode = (r && r.success === false && r.message === 'Informe tokem e tag.') ? 400 : 200;
                return res.status(statusCode).json(r);
            }

            return res.status(200).json({
                success: true,
                via: 'tracking_fluxo',
                total: results.length,
                applied: results.filter(function (r) { return r.applied; }).length,
                ignored: results.filter(function (r) { return r.ignored; }).length,
                results: results
            });
        } catch (err) {
            console.error('[tracking_fluxo] erro:', err);
            return res.status(500).json({
                success: false,
                message: 'Erro ao processar tracking_fluxo',
                error: err && err.message
            });
        }
    });

    /**
     * API cliente: ciclos de rastreamento (TrackingRastreamento) sem _ids internos.
     * Params (query GET ou body POST):
     * - tokem_id_seal (= id_conta)
     * - data_inicio / data_fim (ISO ou YYYY-MM-DD HH:mm:ss) — filtra ultima_leitura
     * - tag (opcional), limite (opcional, default 500)
     */
    function parseFiltroDataRastreamentoApi(raw) {
        if (!raw && raw !== 0) return null;
        if (raw instanceof Date && !isNaN(raw.getTime())) return raw;
        const str = String(raw).trim();
        if (!str) return null;
        const mLocal = moment(str, 'YYYY-MM-DD HH:mm:ss', true);
        if (mLocal.isValid()) return mLocal.utcOffset(-3, true).toDate();
        const mIso = moment(str);
        if (mIso.isValid()) return mIso.toDate();
        return null;
    }

    function etapaParaApiCliente(et) {
        if (!et) return null;
        const clique = et.cliquePdi || null;
        return {
            numero: et.numero != null ? et.numero : null,
            nome: et.nome || '',
            status: et.status || 'pendente',
            badge: et.badge || '',
            chegada: et.chegadaLabel || '—',
            chegada_em: et.chegada || null,
            permanencia: et.permanenciaLabel || '—',
            permanencia_minutos: et.permanencia != null ? et.permanencia : null,
            max_permanencia_minutos: et.maxPermanencia != null ? et.maxPermanencia : 0,
            min_permanencia_minutos: et.minPermanencia != null ? et.minPermanencia : 0,
            alerta_permanencia: !!et.alertaPermanencia,
            deslocamento_proxima: et.transitLabel || '—',
            deslocamento_proxima_minutos: et.transitSeguinte != null ? et.transitSeguinte : null,
            max_deslocamento_minutos: et.maxTransit != null ? et.maxTransit : 0,
            alerta_deslocamento: !!et.alertaTransit,
            direto: !!et.direto,
            concluido_por_ausencia: !!et.encerradoAusencia,
            clique_pdi: clique
                ? {
                    hora: clique.hora || '',
                    data: clique.label || '',
                    sequence: clique.sequence || '',
                    id_mac: clique.id_mac || ''
                }
                : (et.exibeCliquePdi ? { hora: '—', data: '', sequence: '', id_mac: '' } : null)
        };
    }

    function cicloParaApiCliente(doc) {
        if (!doc) return null;
        const etapas = Array.isArray(doc.etapas)
            ? doc.etapas.map(etapaParaApiCliente).filter(Boolean)
            : [];
        const clique = doc.cliquePdi || null;
        return {
            titulo: doc.titulo || doc.tag || '—',
            ciclo: doc.ciclo != null ? doc.ciclo : 1,
            tag: doc.tag || '',
            sequence: doc.sequence || '',
            fluxo: doc.fluxoDescricao || '',
            status_geral: doc.statusGeral || '',
            tem_desvio: !!doc.temDesvio,
            aberto: !!doc.aberto,
            encerrado_por_ausencia: !!doc.encerrado_ausencia,
            ultima_leitura: doc.ultimaLeituraLabel || '',
            ultima_leitura_em: doc.ultimaLeitura || null,
            progresso: {
                visitadas: doc.visitadas != null ? doc.visitadas : 0,
                total_etapas: doc.totalEtapas != null ? doc.totalEtapas : etapas.length,
                pct: doc.pct != null ? doc.pct : 0,
                texto: (doc.visitadas != null ? doc.visitadas : 0) + '/' +
                    (doc.totalEtapas != null ? doc.totalEtapas : etapas.length) +
                    ' · ' + (doc.pct != null ? doc.pct : 0) + '%'
            },
            clique_pdi: clique
                ? {
                    hora: clique.hora || '',
                    data: clique.label || '',
                    sequence: clique.sequence || '',
                    id_mac: clique.id_mac || ''
                }
                : null,
            etapas: etapas
        };
    }

    async function consultarRastreamentoApiCliente(params) {
        params = params || {};
        const TrackingRastreamento = require('../models/trackingrastreamento');
        const Conta = require('../models/conta');

        const tokemIdSeal = String(params.tokem_id_seal || params.id_conta || '').trim();
        if (!tokemIdSeal) {
            return {
                statusCode: 400,
                body: {
                    success: false,
                    message: 'Informe tokem_id_seal (id da conta Seal).'
                }
            };
        }

        const conta = await Conta.findById(tokemIdSeal).select('_id').lean();
        if (!conta) {
            return {
                statusCode: 404,
                body: {
                    success: false,
                    message: 'Conta não encontrada para o tokem_id_seal informado.'
                }
            };
        }

        const dataInicio = parseFiltroDataRastreamentoApi(params.data_inicio || params.desde);
        const dataFim = parseFiltroDataRastreamentoApi(params.data_fim || params.ate);
        if (!dataInicio || !dataFim) {
            return {
                statusCode: 400,
                body: {
                    success: false,
                    message: 'Informe data_inicio e data_fim (ISO ou YYYY-MM-DD HH:mm:ss).'
                }
            };
        }
        if (dataInicio.getTime() > dataFim.getTime()) {
            return {
                statusCode: 400,
                body: {
                    success: false,
                    message: 'data_inicio não pode ser maior que data_fim.'
                }
            };
        }

        let limite = parseInt(params.limite || params.limit, 10);
        if (!Number.isFinite(limite) || limite <= 0) limite = 500;
        if (limite > 2000) limite = 2000;

        const filtro = {
            id_conta: tokemIdSeal,
            ultimaLeitura: { $gte: dataInicio, $lte: dataFim }
        };
        const tagFiltro = String(params.tag || '').trim();
        if (tagFiltro) filtro.tag = tagFiltro;

        const docs = await TrackingRastreamento.find(filtro)
            .sort({ ultimaLeitura: -1 })
            .limit(limite)
            .lean();

        const ciclos = (docs || []).map(cicloParaApiCliente).filter(Boolean);

        return {
            statusCode: 200,
            body: {
                success: true,
                tokem_id_seal: tokemIdSeal,
                filtro: {
                    data_inicio: dataInicio,
                    data_fim: dataFim,
                    tag: tagFiltro || null
                },
                total: ciclos.length,
                ciclos: ciclos
            }
        };
    }

    app.get('/_bd/tracking/rastreamento', async (req, res) => {
        try {
            const out = await consultarRastreamentoApiCliente(req.query || {});
            return res.status(out.statusCode).json(out.body);
        } catch (err) {
            console.error('[tracking/rastreamento GET] erro:', err);
            return res.status(500).json({
                success: false,
                message: 'Erro ao consultar rastreamento',
                error: err && err.message
            });
        }
    });

    app.post('/_bd/tracking/rastreamento', async (req, res) => {
        try {
            const out = await consultarRastreamentoApiCliente(Object.assign({}, req.query || {}, req.body || {}));
            return res.status(out.statusCode).json(out.body);
        } catch (err) {
            console.error('[tracking/rastreamento POST] erro:', err);
            return res.status(500).json({
                success: false,
                message: 'Erro ao consultar rastreamento',
                error: err && err.message
            });
        }
    });

    /**
     * API cliente: mesmo filtro da /rastreamento, mas agrupa por item
     * (formato da tela rastreamento_item — timeline só com etapas visitadas).
     * Rotas novas; não altera /_bd/tracking/rastreamento.
     */
    function etapaVisitadaApiItem(et) {
        if (!et) return false;
        const st = String(et.status || '').toLowerCase();
        return st !== 'pendente' && st !== 'pulada';
    }

    function parseDataApiItem(v) {
        if (!v && v !== 0) return null;
        const d = v instanceof Date ? v : new Date(v);
        return isNaN(d.getTime()) ? null : d;
    }

    function etapaTimelineApiItem(et, ciclo) {
        if (!et || !etapaVisitadaApiItem(et)) return null;
        const chegada = parseDataApiItem(et.chegada);
        return {
            numero: et.numero != null ? et.numero : null,
            nome: et.nome || (et.numero != null ? ('Etapa ' + et.numero) : ''),
            status: et.status || '',
            chegada: et.chegadaLabel || (chegada ? moment(chegada).utcOffset(-3).format('HH:mm') : '—'),
            chegada_em: chegada,
            permanencia: et.permanenciaLabel || '—',
            permanencia_minutos: et.permanencia != null ? et.permanencia : null,
            max_permanencia_minutos: et.maxPermanencia != null ? Number(et.maxPermanencia) || 0 : 0,
            alerta_permanencia: !!et.alertaPermanencia,
            deslocamento_proxima: et.transitLabel || '',
            deslocamento_proxima_minutos: et.transitSeguinte != null ? et.transitSeguinte : null,
            alerta_deslocamento: !!et.alertaTransit,
            ciclo: ciclo != null ? ciclo : 1
        };
    }

    function montarCardsRastreamentoItemApi(docs) {
        const porItem = {};
        (docs || []).forEach(function (doc) {
            if (!doc) return;
            const idItem = strId(doc.id_item) || String(doc.tag || '').trim().toUpperCase();
            if (!idItem) return;
            if (!porItem[idItem]) {
                porItem[idItem] = {
                    id_item: strId(doc.id_item) || null,
                    tag: doc.tag || '',
                    titulo: doc.titulo || doc.tag || '—',
                    sequence: doc.sequence || '',
                    fluxo: doc.fluxoDescricao || '',
                    docs: [],
                    ultimaLeitura: parseDataApiItem(doc.ultimaLeitura)
                };
            }
            porItem[idItem].docs.push(doc);
            const ul = parseDataApiItem(doc.ultimaLeitura);
            if (ul && (!porItem[idItem].ultimaLeitura || ul > porItem[idItem].ultimaLeitura)) {
                porItem[idItem].ultimaLeitura = ul;
            }
            if (doc.sequence && !porItem[idItem].sequence) porItem[idItem].sequence = doc.sequence;
            if (doc.titulo) porItem[idItem].titulo = doc.titulo;
            if (doc.fluxoDescricao) porItem[idItem].fluxo = doc.fluxoDescricao;
            if (doc.tag) porItem[idItem].tag = doc.tag;
        });

        const cards = Object.keys(porItem).map(function (key) {
            const g = porItem[key];
            const etapas = [];
            (g.docs || []).forEach(function (doc) {
                const ciclo = doc.ciclo != null ? doc.ciclo : 1;
                (Array.isArray(doc.etapas) ? doc.etapas : []).forEach(function (et) {
                    const n = etapaTimelineApiItem(et, ciclo);
                    if (n) etapas.push(n);
                });
            });

            etapas.sort(function (a, b) {
                const ta = a.chegada_em ? a.chegada_em.getTime() : 0;
                const tb = b.chegada_em ? b.chegada_em.getTime() : 0;
                if (ta !== tb) return ta - tb;
                return (Number(a.numero) || 0) - (Number(b.numero) || 0);
            });

            for (let i = 0; i < etapas.length - 1; i++) {
                const atual = etapas[i];
                const prox = etapas[i + 1];
                if (atual.chegada_em && prox.chegada_em) {
                    const mins = Math.max(
                        0,
                        Math.round((prox.chegada_em.getTime() - atual.chegada_em.getTime()) / 60000)
                    );
                    if (atual.permanencia_minutos != null) {
                        const desloc = Math.max(0, mins - Number(atual.permanencia_minutos || 0));
                        atual.deslocamento_proxima_minutos = desloc;
                        atual.deslocamento_proxima = desloc + ' min';
                    } else if (!atual.deslocamento_proxima || atual.deslocamento_proxima === '—') {
                        atual.deslocamento_proxima_minutos = mins;
                        atual.deslocamento_proxima = mins + ' min';
                    }
                }
            }

            return {
                id_item: g.id_item,
                tag: g.tag,
                titulo: g.titulo,
                sequence: g.sequence || '',
                fluxo: g.fluxo || '',
                ciclos: (g.docs || []).length,
                ultima_leitura: g.ultimaLeitura
                    ? moment(g.ultimaLeitura).utcOffset(-3).format('HH:mm')
                    : '',
                ultima_leitura_em: g.ultimaLeitura || null,
                total_etapas_visitadas: etapas.length,
                etapas: etapas
            };
        }).filter(function (c) {
            return c.etapas && c.etapas.length;
        });

        cards.sort(function (a, b) {
            const ta = a.ultima_leitura_em ? new Date(a.ultima_leitura_em).getTime() : 0;
            const tb = b.ultima_leitura_em ? new Date(b.ultima_leitura_em).getTime() : 0;
            return tb - ta;
        });

        return cards;
    }

    async function consultarRastreamentoItemApiCliente(params) {
        params = params || {};
        const TrackingRastreamento = require('../models/trackingrastreamento');
        const Conta = require('../models/conta');

        const tokemIdSeal = String(params.tokem_id_seal || params.id_conta || '').trim();
        if (!tokemIdSeal) {
            return {
                statusCode: 400,
                body: {
                    success: false,
                    message: 'Informe tokem_id_seal (id da conta Seal).'
                }
            };
        }

        const conta = await Conta.findById(tokemIdSeal).select('_id').lean();
        if (!conta) {
            return {
                statusCode: 404,
                body: {
                    success: false,
                    message: 'Conta não encontrada para o tokem_id_seal informado.'
                }
            };
        }

        const dataInicio = parseFiltroDataRastreamentoApi(params.data_inicio || params.desde);
        const dataFim = parseFiltroDataRastreamentoApi(params.data_fim || params.ate);
        if (!dataInicio || !dataFim) {
            return {
                statusCode: 400,
                body: {
                    success: false,
                    message: 'Informe data_inicio e data_fim (ISO ou YYYY-MM-DD HH:mm:ss).'
                }
            };
        }
        if (dataInicio.getTime() > dataFim.getTime()) {
            return {
                statusCode: 400,
                body: {
                    success: false,
                    message: 'data_inicio não pode ser maior que data_fim.'
                }
            };
        }

        let limite = parseInt(params.limite || params.limit, 10);
        if (!Number.isFinite(limite) || limite <= 0) limite = 500;
        if (limite > 2000) limite = 2000;

        const filtro = {
            id_conta: tokemIdSeal,
            ultimaLeitura: { $gte: dataInicio, $lte: dataFim }
        };
        const tagFiltro = String(params.tag || '').trim();
        if (tagFiltro) filtro.tag = tagFiltro;
        const idItemFiltro = String(params.id_item || '').trim();
        if (idItemFiltro) filtro.id_item = idItemFiltro;

        const docs = await TrackingRastreamento.find(filtro)
            .sort({ ultimaLeitura: -1 })
            .limit(limite)
            .lean();

        const itens = montarCardsRastreamentoItemApi(docs);

        return {
            statusCode: 200,
            body: {
                success: true,
                tokem_id_seal: tokemIdSeal,
                filtro: {
                    data_inicio: dataInicio,
                    data_fim: dataFim,
                    tag: tagFiltro || null,
                    id_item: idItemFiltro || null
                },
                total: itens.length,
                itens: itens
            }
        };
    }

    app.get('/_bd/tracking/rastreamento_item', async (req, res) => {
        try {
            const out = await consultarRastreamentoItemApiCliente(req.query || {});
            return res.status(out.statusCode).json(out.body);
        } catch (err) {
            console.error('[tracking/rastreamento_item GET] erro:', err);
            return res.status(500).json({
                success: false,
                message: 'Erro ao consultar rastreamento por item',
                error: err && err.message
            });
        }
    });

    app.post('/_bd/tracking/rastreamento_item', async (req, res) => {
        try {
            const out = await consultarRastreamentoItemApiCliente(
                Object.assign({}, req.query || {}, req.body || {})
            );
            return res.status(out.statusCode).json(out.body);
        } catch (err) {
            console.error('[tracking/rastreamento_item POST] erro:', err);
            return res.status(500).json({
                success: false,
                message: 'Erro ao consultar rastreamento por item',
                error: err && err.message
            });
        }
    });

    setInterval(sweepJanelasMemoria, SWEEP_JANELA_MS);

    setInterval(function () {
        pollPendentesSequencePrimeiraEtapa({ logTag: '[tracking]' }).catch(function (err) {
            console.error(
                '[tracking] poll sequence Sepioo:',
                err && err.message ? err.message : err
            );
        });
    }, SEQUENCE_POLL_MS);

    // =========================================================================
    // Rastreamento persistido (regras homologadas do board + intervalo_ausencia)
    // Front (rastreamento.js) apenas visualiza TrackingRastreamento.
    // =========================================================================

    const RASTREAMENTO_SWEEP_MS = 5000;
    const RASTREAMENTO_JANELA_HORAS_DEFAULT = 48;
    const _sweepRastreamentoRodando = { v: false };

    function rastStrId(v) {
        if (v == null) return '';
        if (typeof v === 'object' && v._id) return String(v._id).trim();
        return String(v).trim();
    }

    function rastParseData(v) {
        if (!v && v !== 0) return null;
        const d = v instanceof Date ? v : new Date(v);
        return isNaN(d.getTime()) ? null : d;
    }

    function rastNivelValor(reg, campo) {
        return rastStrId(reg && reg[campo]);
    }

    function rastRegistroNaEtapa(reg, etapa) {
        if (!reg || !etapa) return false;
        const niveis = ['id_nivel_loc1', 'id_nivel_loc2', 'id_nivel_loc3', 'id_nivel_loc4'];
        let definiu = false;
        for (let i = 0; i < niveis.length; i++) {
            const esperado = rastStrId(etapa[niveis[i]]);
            if (!esperado) continue;
            definiu = true;
            if (rastNivelValor(reg, niveis[i]) !== esperado) return false;
        }
        return definiu;
    }

    function rastOrdenarEtapas(fluxo) {
        const etapas = Array.isArray(fluxo && fluxo.etapas) ? fluxo.etapas.slice() : [];
        etapas.sort(function (a, b) {
            const na = Number(a.etapa_numero) || 0;
            const nb = Number(b.etapa_numero) || 0;
            return na - nb || String(a.etapa_descricao || '').localeCompare(String(b.etapa_descricao || ''));
        });
        etapas.forEach(function (e, idx) {
            if (!e.etapa_numero) e.etapa_numero = idx + 1;
        });
        return etapas;
    }

    function rastFluxoAtivo(f) {
        if (!f) return false;
        const a = f.ativo;
        return a === 1 || a === '1' || a === true;
    }

    function rastMinutosEntre(de, ate) {
        if (!de || !ate) return null;
        const a = rastParseData(de);
        const b = rastParseData(ate);
        if (!a || !b) return null;
        return Math.max(0, Math.round((b.getTime() - a.getTime()) / 60000));
    }

    function rastInstanteFimNaEtapa(reg) {
        if (!reg) return null;
        const dp = rastParseData(reg.data_permanecia);
        const dr = rastParseData(reg.data_registro);
        if (dp && dr && dp.getTime() > dr.getTime()) return reg.data_permanecia;
        if (dp && !dr) return reg.data_permanecia;
        return reg.data_registro;
    }

    function rastFormatHora(d) {
        const dt = rastParseData(d);
        // Labels do board em horário de Brasília (UTC-3), igual ao front homologado
        return dt ? moment(dt).utcOffset(-3).format('HH:mm') : '—';
    }

    function rastFmtMinutos(min) {
        if (min == null || min === '') return '—';
        const n = Math.round(Number(min));
        if (!Number.isFinite(n)) return '—';
        return n + ' min';
    }

    function rastIndiceEtapaRegistro(reg, etapas) {
        if (!reg || !etapas || !etapas.length) return -1;
        for (let e = 0; e < etapas.length; e++) {
            if (rastRegistroNaEtapa(reg, etapas[e])) return e;
        }
        return -1;
    }

    function rastFatiaTemEtapaFluxo(fatia, etapas) {
        return (fatia || []).some(function (r) {
            return rastIndiceEtapaRegistro(r, etapas) >= 0;
        });
    }

    /** Divide leituras da tag em ciclos do fluxo (homologado). */
    function rastFatiarCiclos(regs, etapas) {
        if (!regs || !regs.length || !etapas || !etapas.length) return [];

        const segmentos = [];
        let inicio = 0;
        let pico = -1;

        for (let i = 0; i < regs.length; i++) {
            const idx = rastIndiceEtapaRegistro(regs[i], etapas);

            if (idx >= 0 && pico >= 0 && idx < pico) {
                const anteriores = regs.slice(inicio, i);
                if (rastFatiaTemEtapaFluxo(anteriores, etapas)) segmentos.push(anteriores);
                inicio = i;
                pico = idx;
                continue;
            }

            if (idx > pico) pico = idx;
        }

        const ultimos = regs.slice(inicio);
        if (rastFatiaTemEtapaFluxo(ultimos, etapas)) segmentos.push(ultimos);

        return segmentos;
    }

    function rastIndiceUltimaEtapa(regs, etapas) {
        for (let i = regs.length - 1; i >= 0; i--) {
            for (let e = 0; e < etapas.length; e++) {
                if (rastRegistroNaEtapa(regs[i], etapas[e])) return e;
            }
        }
        return -1;
    }

    function rastSequenceDoItem(item) {
        if (!item) return '';
        const vs = item.vinculos_device;
        if (!Array.isArray(vs) || !vs.length) return '';
        for (let i = 0; i < vs.length; i++) {
            const d = String((vs[i] && vs[i].descricao) || '').trim();
            if (d) return d;
        }
        return '';
    }

    function rastCliquePdiDoItem(item) {
        if (!item) return null;
        const vs = item.vinculos_device;
        if (!Array.isArray(vs) || !vs.length) return null;

        let melhor = null;
        for (let i = 0; i < vs.length; i++) {
            const v = vs[i];
            if (!v || !v.button_click) continue;
            const d = rastParseData(v.button_click);
            if (!d) continue;
            if (!melhor || d.getTime() > melhor.data.getTime()) {
                melhor = {
                    data: d,
                    label: moment(d).utcOffset(-3).format('DD/MM HH:mm:ss'),
                    hora: moment(d).utcOffset(-3).format('HH:mm'),
                    id_mac: v.id_mac || '',
                    sequence: String(v.descricao || '').trim()
                };
            }
        }
        return melhor;
    }

    function rastTituloTag(item, categoria, tag) {
        if (categoria && categoria.descricao) return String(categoria.descricao).trim();
        if (item) {
            if (item.descricao) return item.descricao;
            if (item.inf_compl1) return item.inf_compl1;
        }
        const t = tag ? String(tag) : '';
        if (t.length > 8) return 'Tag …' + t.slice(-6);
        return t || 'Sem tag';
    }

    function rastRefUltimaLeitura(reg) {
        if (!reg) return null;
        return rastParseData(reg.data_permanecia) || rastParseData(reg.data_registro);
    }

    /**
     * Análise de um ciclo (homologado) + fechamento por intervalo_ausencia do gateway.
     * ctx.mapaAusencia: { [id_gateway]: segundos }
     */
    function rastAnalisarTag(regs, fluxo, agora, numeroCiclo, ctx) {
        ctx = ctx || {};
        const mapaAusencia = ctx.mapaAusencia || {};
        const item = ctx.item || null;
        const categoria = ctx.categoria || null;

        const etapas = rastOrdenarEtapas(fluxo);
        if (!etapas.length || !regs || !regs.length) return null;

        const ciclo = Math.max(1, Number(numeroCiclo) || 1);
        const ultimaLeitura = rastParseData(regs[regs.length - 1] && regs[regs.length - 1].data_registro);
        const etapaAtualIdx = rastIndiceUltimaEtapa(regs, etapas);

        let primeiraComMatch = -1;
        for (let pe = 0; pe < etapas.length; pe++) {
            for (let ri = 0; ri < regs.length; ri++) {
                if (rastRegistroNaEtapa(regs[ri], etapas[pe])) {
                    primeiraComMatch = pe;
                    break;
                }
            }
            if (primeiraComMatch >= 0) break;
        }
        if (primeiraComMatch < 0) return null;

        const visitas = [];
        let cursor = 0;
        let temDesvio = primeiraComMatch > 0;
        let alertaGeral = false;
        let encerradoAusencia = false;

        function criarBase(idx, etapa) {
            return {
                numero: etapa.etapa_numero || (idx + 1),
                nome: etapa.etapa_descricao || ('Etapa ' + (idx + 1)),
                status: 'pendente',
                chegada: null,
                chegadaLabel: '—',
                permanencia: null,
                permanenciaLabel: '—',
                maxPermanencia: Number(etapa.tempo_permanencia_maximo) || 0,
                minPermanencia: Number(etapa.tempo_permanencia_minimo) || 0,
                alertaPermanencia: false,
                transitSeguinte: null,
                transitLabel: '—',
                maxTransit: 0,
                alertaTransit: false,
                direto: false,
                badge: '',
                fimNaEtapa: null,
                encerradoAusencia: false,
                id_registro: null,
                id_gateway: null
            };
        }

        for (let e = 0; e < etapas.length; e++) {
            const etapa = etapas[e];
            const cell = criarBase(e, etapa);

            if (e < primeiraComMatch) {
                cell.status = 'pulada';
                cell.badge = 'Etapa pulada';
                visitas.push(cell);
                continue;
            }

            let startIdx = -1;
            for (let j = cursor; j < regs.length; j++) {
                if (rastRegistroNaEtapa(regs[j], etapa)) {
                    startIdx = j;
                    break;
                }
            }

            if (startIdx < 0) {
                visitas.push(cell);
                continue;
            }

            let endIdx = startIdx;
            for (let k = startIdx + 1; k < regs.length; k++) {
                if (rastRegistroNaEtapa(regs[k], etapa)) endIdx = k;
            }

            const regBase = regs[endIdx];
            cell.id_registro = regBase && regBase._id ? String(regBase._id) : null;
            cell.id_gateway = regBase && regBase.id_gateway ? String(regBase.id_gateway) : null;
            cell.chegada = regs[startIdx].data_registro;
            cell.chegadaLabel = rastFormatHora(cell.chegada);
            cell.fimNaEtapa = rastInstanteFimNaEtapa(regBase);

            let saida = null;
            for (let s = endIdx + 1; s < regs.length; s++) {
                if (!rastRegistroNaEtapa(regs[s], etapa)) {
                    saida = regs[s].data_registro;
                    cursor = s;
                    break;
                }
            }

            if (!saida && (e === etapaAtualIdx || endIdx === regs.length - 1)) {
                const ref = rastRefUltimaLeitura(regBase);
                const idGw = rastStrId(regBase && regBase.id_gateway);
                const ausenciaSeg = idGw ? (Number(mapaAusencia[idGw]) || 0) : 0;
                const gapSeg = (ref && agora)
                    ? Math.floor((agora.getTime() - ref.getTime()) / 1000)
                    : 0;

                // Registro-base parou de atualizar (intervalo_ausencia) → concluido
                if (ausenciaSeg > 0 && ref && gapSeg > ausenciaSeg) {
                    saida = ref;
                    cell.status = 'concluido';
                    cell.badge = 'Concluído';
                    cell.encerradoAusencia = true;
                    encerradoAusencia = true;
                    cursor = endIdx + 1;
                } else {
                    saida = agora;
                    cell.status = 'aqui';
                    cell.badge = 'Aqui agora';
                    cursor = (endIdx === regs.length - 1) ? regs.length : (endIdx + 1);
                }
            } else if (saida) {
                if (e < etapaAtualIdx || (e === etapaAtualIdx && saida !== agora)) {
                    cell.status = 'concluido';
                    cell.badge = 'Concluído';
                }
                cursor = Math.max(cursor, endIdx + 1);
            }

            cell.permanencia = rastMinutosEntre(cell.chegada, saida || agora);
            cell.permanenciaLabel = rastFmtMinutos(cell.permanencia);

            if (cell.maxPermanencia > 0 && cell.permanencia != null && cell.permanencia > cell.maxPermanencia) {
                cell.alertaPermanencia = true;
                if (cell.status === 'aqui') {
                    cell.status = 'alerta';
                } else if (cell.status === 'ok' || cell.status === 'concluido') {
                    cell.status = 'alerta';
                    if (!cell.badge) cell.badge = 'Concluído';
                }
                alertaGeral = true;
            }

            visitas.push(cell);
        }

        for (let t = 0; t < visitas.length - 1; t++) {
            const prox = visitas[t + 1];
            if (!prox.chegada || prox.status === 'pendente') continue;

            let origemIdx = t;
            while (
                origemIdx >= 0 &&
                (visitas[origemIdx].status === 'pulada' ||
                    visitas[origemIdx].status === 'pendente' ||
                    !visitas[origemIdx].chegada)
            ) {
                origemIdx--;
            }
            if (origemIdx < 0) continue;

            const origem = visitas[origemIdx];
            const etapaOrigem = etapas[origemIdx];
            origem.maxTransit = Number(etapaOrigem.tempo_descolamento_proxima_etapa) || 0;

            const pulou = (t + 1 - origemIdx) > 1;
            const fimOrigem = origem.fimNaEtapa || origem.chegada;

            origem.transitSeguinte = rastMinutosEntre(fimOrigem, prox.chegada);
            origem.transitLabel = rastFmtMinutos(origem.transitSeguinte) + (pulou ? ' · direto' : '');
            if (pulou) prox.direto = true;

            if (origem.maxTransit > 0 && origem.transitSeguinte != null && origem.transitSeguinte > origem.maxTransit) {
                origem.alertaTransit = true;
                alertaGeral = true;
            }
        }

        function etapaConcluida(v) {
            return v && (v.status === 'ok' || v.status === 'concluido' || v.encerradoAusencia);
        }

        const visitadas = visitas.filter(function (v) {
            return v.status !== 'pendente' && v.status !== 'pulada';
        }).length;
        const concluiuUltima = visitas.length && etapaConcluida(visitas[visitas.length - 1]);
        const pct = etapas.length ? Math.round((visitadas / etapas.length) * 100) : 0;

        const encerrado = concluiuUltima ||
            (etapaAtualIdx === etapas.length - 1 && visitas[etapas.length - 1] &&
                etapaConcluida(visitas[etapas.length - 1]));
        let statusGeral = '';
        if (encerrado && (temDesvio || alertaGeral)) statusGeral = 'Encerrado com desvio';
        else if (encerrado) statusGeral = 'Encerrado';
        else if (alertaGeral) statusGeral = 'Em alerta';

        const t0 = rastParseData(regs[0].data_registro);
        const chaveCiclo = String(regs[0].tag) + '-c' + ciclo + '-' + (t0 ? t0.getTime() : regs[0]._id || '');
        const cliquePdi = rastCliquePdiDoItem(item);

        let idxUltimaVisitada = -1;
        for (let ui = visitas.length - 1; ui >= 0; ui--) {
            if (visitas[ui].status !== 'pendente' && visitas[ui].status !== 'pulada') {
                idxUltimaVisitada = ui;
                break;
            }
        }
        if (idxUltimaVisitada < 0 && visitas.length) idxUltimaVisitada = visitas.length - 1;

        if (idxUltimaVisitada >= 0) {
            visitas[idxUltimaVisitada].exibeCliquePdi = true;
            visitas[idxUltimaVisitada].cliquePdi = cliquePdi;
            visitas[idxUltimaVisitada].cliquePdiLabel = cliquePdi ? cliquePdi.hora : '';
            if (cliquePdi) visitas[idxUltimaVisitada].badgeClique = 'PDI ' + cliquePdi.hora;
        }

        const aberto = visitas.some(function (v) {
            return v.status === 'aqui' || (v.status === 'alerta' && v.badge === 'Aqui agora');
        });

        return {
            tag: regs[0].tag,
            chave: chaveCiclo,
            titulo: rastTituloTag(item, categoria, regs[0].tag),
            sequence: rastSequenceDoItem(item),
            cliquePdi: cliquePdi,
            ciclo: ciclo,
            fluxoDescricao: (fluxo && fluxo.descricao) || 'Fluxo',
            id_fluxo: fluxo && fluxo._id,
            id_item: item && item._id,
            id_categoria: (item && item.id_categoria) || (categoria && categoria._id) || null,
            etapas: visitas,
            totalEtapas: etapas.length,
            visitadas: visitadas,
            pct: pct,
            ultimaLeitura: ultimaLeitura,
            ultimaLeituraLabel: rastFormatHora(ultimaLeitura),
            statusGeral: statusGeral,
            etapaAtualIdx: etapaAtualIdx,
            temDesvio: temDesvio || alertaGeral,
            aberto: aberto,
            encerrado_ausencia: encerradoAusencia,
            ids_registros: regs.map(function (r) { return r && r._id; }).filter(Boolean)
        };
    }

    function rastMontarLinhasTag(regs, fluxo, agora, ctx) {
        const etapasFluxo = rastOrdenarEtapas(fluxo);
        const fatias = rastFatiarCiclos(regs, etapasFluxo);
        const linhas = [];

        if (!fatias.length) {
            const linhaUnica = rastAnalisarTag(regs, fluxo, agora, 1, ctx);
            if (linhaUnica) linhas.push(linhaUnica);
            return linhas;
        }

        fatias.forEach(function (fatia, idx) {
            const linha = rastAnalisarTag(fatia, fluxo, agora, idx + 1, ctx);
            if (linha) linhas.push(linha);
        });
        return linhas;
    }

    async function rastCarregarMapaAusencia(idGateways) {
        const ids = Array.from(new Set((idGateways || []).map(rastStrId).filter(Boolean)));
        const mapa = {};
        if (!ids.length) return mapa;
        const gws = await Gateway.find({ _id: { $in: ids } }).select('_id intervalo_ausencia').lean();
        (gws || []).forEach(function (g) {
            mapa[rastStrId(g._id)] = Number(g.intervalo_ausencia) || 0;
        });
        return mapa;
    }

    async function sincronizarRastreamentoPorTag(opts) {
        opts = opts || {};
        const TrackingFluxo = require('../models/trackingfluxo');
        const TrackingRastreamento = require('../models/trackingrastreamento');
        const Categoria = require('../models/categoria');

        const idConta = rastStrId(opts.idConta);
        const tag = formatarTagLeitura(opts.tag);
        if (!idConta || !tag) return { ok: false, message: 'idConta/tag obrigatórios' };

        const janelaHoras = Number(opts.janelaHoras) > 0
            ? Number(opts.janelaHoras)
            : RASTREAMENTO_JANELA_HORAS_DEFAULT;
        const desde = moment().subtract(janelaHoras, 'hours').toDate();
        const agora = new Date();

        const regs = await Registro.find({
            id_conta: idConta,
            tag: tag,
            data_registro: { $gte: desde }
        })
            .sort({ data_registro: 1 })
            .lean();

        if (!regs.length) {
            return { ok: true, linhas: 0 };
        }

        let item = await Item.findOne({ tag: tag, id_conta: idConta }).lean();
        if (!item && regs[regs.length - 1].id_item) {
            item = await Item.findOne({ _id: regs[regs.length - 1].id_item, id_conta: idConta }).lean();
        }

        const idCategoria = rastStrId((item && item.id_categoria) || regs[regs.length - 1].id_categoria);
        let categoria = null;
        if (idCategoria) {
            categoria = await Categoria.findOne({ _id: idCategoria, id_conta: idConta }).lean();
        }

        const fluxos = await TrackingFluxo.find({ id_conta: idConta }).lean();
        const ativos = (fluxos || []).filter(rastFluxoAtivo);
        let fluxo = null;
        for (let i = 0; i < ativos.length; i++) {
            const fc = rastStrId(ativos[i].id_categoria);
            if (!fc || fc === idCategoria) {
                fluxo = ativos[i];
                break;
            }
        }
        if (!fluxo && ativos.length === 1) fluxo = ativos[0];
        if (!fluxo) return { ok: true, linhas: 0, message: 'sem fluxo' };

        const idGws = regs.map(function (r) { return r.id_gateway; });
        const mapaAusencia = await rastCarregarMapaAusencia(idGws);

        const ctx = { item: item, categoria: categoria, mapaAusencia: mapaAusencia };
        let linhas = rastMontarLinhasTag(regs, fluxo, agora, ctx);
        const idFluxo = rastStrId(fluxo._id);

        // Apenas 1 ciclo aberto por tag+fluxo (o mais recente)
        let idxUltimoAberto = -1;
        for (let i = 0; i < linhas.length; i++) {
            if (linhas[i] && linhas[i].aberto) idxUltimoAberto = i;
        }
        if (idxUltimoAberto >= 0) {
            linhas = linhas.map(function (linha, idx) {
                if (idx === idxUltimoAberto || !linha.aberto) return linha;
                const etapasFechadas = (linha.etapas || []).map(function (et) {
                    if (et.status !== 'aqui' && !(et.status === 'alerta' && et.badge === 'Aqui agora')) {
                        return et;
                    }
                    return Object.assign({}, et, {
                        status: 'concluido',
                        badge: 'Concluído',
                        encerradoAusencia: true
                    });
                });
                return Object.assign({}, linha, {
                    aberto: false,
                    encerrado_ausencia: true,
                    etapas: etapasFechadas,
                    statusGeral: linha.statusGeral || 'Encerrado'
                });
            });
        }

        const chaves = [];
        for (let i = 0; i < linhas.length; i++) {
            const linha = linhas[i];
            const payload = {
                id_conta: idConta,
                id_fluxo: rastStrId(linha.id_fluxo || idFluxo),
                id_item: rastStrId(linha.id_item || (item && item._id)),
                id_categoria: rastStrId(linha.id_categoria || idCategoria),
                tag: linha.tag,
                chave: linha.chave,
                ciclo: linha.ciclo,
                titulo: linha.titulo,
                sequence: linha.sequence || '',
                fluxoDescricao: linha.fluxoDescricao,
                statusGeral: linha.statusGeral || '',
                pct: linha.pct || 0,
                visitadas: linha.visitadas || 0,
                totalEtapas: linha.totalEtapas || 0,
                etapaAtualIdx: linha.etapaAtualIdx,
                temDesvio: !!linha.temDesvio,
                etapas: linha.etapas || [],
                cliquePdi: linha.cliquePdi || null,
                ultimaLeitura: linha.ultimaLeitura || null,
                ultimaLeituraLabel: linha.ultimaLeituraLabel || '',
                ids_registros: linha.ids_registros || [],
                aberto: !!linha.aberto,
                encerrado_ausencia: !!linha.encerrado_ausencia
            };

            chaves.push(linha.chave);
            await TrackingRastreamento.findOneAndUpdate(
                { id_conta: idConta, chave: linha.chave },
                { $set: payload },
                { upsert: true, new: true, setDefaultsOnInsert: true }
            );
        }

        // Remove órfãos / duplicatas da mesma tag+fluxo fora do conjunto atual
        await TrackingRastreamento.deleteMany({
            id_conta: idConta,
            tag: tag,
            id_fluxo: idFluxo,
            chave: { $nin: chaves }
        });

        // Garante no máximo 1 doc aberto persistido
        const abertos = await TrackingRastreamento.find({
            id_conta: idConta,
            tag: tag,
            id_fluxo: idFluxo,
            aberto: true
        })
            .sort({ ultimaLeitura: -1 })
            .lean();

        if (abertos.length > 1) {
            const manterId = abertos[0]._id;
            await TrackingRastreamento.updateMany(
                {
                    id_conta: idConta,
                    tag: tag,
                    id_fluxo: idFluxo,
                    aberto: true,
                    _id: { $ne: manterId }
                },
                { $set: { aberto: false, encerrado_ausencia: true } }
            );
        }

        return { ok: true, linhas: linhas.length, chaves: chaves };
    }

    async function sweepRastreamentoAusencia() {
        if (_sweepRastreamentoRodando.v) return;
        _sweepRastreamentoRodando.v = true;
        try {
            const TrackingRastreamento = require('../models/trackingrastreamento');
            const abertos = await TrackingRastreamento.find({ aberto: true })
                .select('id_conta tag')
                .limit(200)
                .lean();

            const vistos = {};
            for (let i = 0; i < abertos.length; i++) {
                const doc = abertos[i];
                const k = rastStrId(doc.id_conta) + '::' + String(doc.tag || '').trim();
                if (!k || vistos[k]) continue;
                vistos[k] = true;
                try {
                    await sincronizarRastreamentoPorTag({
                        idConta: doc.id_conta,
                        tag: doc.tag,
                        janelaHoras: RASTREAMENTO_JANELA_HORAS_DEFAULT
                    });
                } catch (eTag) {
                    console.error(
                        '[tracking] sweep rastreamento tag:',
                        eTag && eTag.message ? eTag.message : eTag
                    );
                }
            }
        } catch (err) {
            console.error(
                '[tracking] sweep rastreamento:',
                err && err.message ? err.message : err
            );
        } finally {
            _sweepRastreamentoRodando.v = false;
        }
    }

    setInterval(sweepRastreamentoAusencia, RASTREAMENTO_SWEEP_MS);

};
