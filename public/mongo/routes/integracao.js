const categoria = require("../models/categoria");
const categoria_item = require("../models/categoria_item");
const colaborador = require("../models/colaborador");
const conta = require("../models/conta");
const funcao = require("../models/funcao");
const gateway = require("../models/gateway");
const item = require("../models/item");
const localizacao = require("../models/localizacao");
const registro = require("../models/registro");
const movimentacao = require("../models/movimentacao");
const movimentacao_mov = require("../models/movimentacao_mov");
const movimentacao_mov_item = require("../models/movimentacao_mov_item");
const movimentacao_item = require("../models/movimentacao_item");
const processos = require("../models/processos");
const registro_colaborador = require("../models/registro_colaborador");
const trackingregra = require("../models/trackingregra");

const sr_solucoes = require("../models/sr_solucoes");
const sr_categorias = require("../models/sr_categorias");

const shortid = require('shortid');
const fs = require('fs');
const readline = require('readline');
const axios = require('axios'); // se for enviar via HTTP
const moment = require('moment');

// const baseUrl = 'http://localhost:3000';
const baseUrl = 'https://sealv3-production.up.railway.app';

// const baseUrl = 'http://10.10.20.101:3000';
// const baseUrl = 'https://connectiot-app.azurewebsites.net';

module.exports = (app, dbConnection) => {

    /**
     * API externa: Authorization: Bearer <id_conta>
     * Conta deve existir (e preferencialmente ativo=1).
     */
    async function autenticarBearerConta(req, res) {
        const header = String(req.headers.authorization || '').trim();
        const match = header.match(/^Bearer\s+(.+)$/i);
        if (!match) {
            res.status(401).json({
                success: false,
                error: 'Authorization Bearer obrigatório (Bearer <id_conta>).'
            });
            return null;
        }

        const idConta = String(match[1] || '').trim();
        if (!idConta) {
            res.status(401).json({
                success: false,
                error: 'Bearer inválido.'
            });
            return null;
        }

        const ContaModel = require('../models/conta');
        const regConta = await ContaModel.findById(idConta).lean();
        if (!regConta) {
            res.status(401).json({
                success: false,
                error: 'Conta não encontrada.'
            });
            return null;
        }

        if (regConta.ativo != null && Number(regConta.ativo) !== 1) {
            res.status(401).json({
                success: false,
                error: 'Conta inativa.'
            });
            return null;
        }

        req.idConta = String(regConta._id);
        req.conta = regConta;
        return regConta;
    }

    /**
     * Aliases de collection para clientes externos (nomenclatura de negócio → model).
     * sku → item | item → categoria | categorias → categoria_item | site → localizacao
     */
    const ALIAS_COLLECTION_API = {
        sku: 'item',
        skus: 'item',
        itens: 'item',
        item: 'categoria',
        items: 'categoria',
        categorias: 'categoria_item',
        categoria: 'categoria',
        site: 'localizacao',
        sites: 'localizacao',
        localizacao: 'localizacao',
        gateway: 'gateway',
        gateways: 'gateway'
    };

    function resolverCollectionApi(nome) {
        const raw = String(nome || '').trim();
        if (!raw) return '';
        const key = raw.toLowerCase();
        return ALIAS_COLLECTION_API[key] || raw;
    }

    /** Campos úteis por model referenciado (descrições para API externa). */
    const SELECT_POPULATE_REF = {
        Conta: 'nome apelido',
        Categoria: 'descricao',
        CategoriaItem: 'descricao',
        Localizacao: 'descricao',
        Gateway: 'descricao tokem',
        Colaborador: 'nome',
        Item: 'descricao tag id_externo',
        Funcao: 'descricao',
        TrackingFluxo: 'descricao',
        TrackingRegra: 'descricao',
        Maquinas: 'descricao'
    };

    /** Lista paths do schema que têm ref (ex.: id_categoria, id_nivel_loc1). */
    function caminhosRefDoSchema(model) {
        const paths = [];
        if (!model || !model.schema) return paths;

        model.schema.eachPath(function (pathname, schematype) {
            if (!pathname || pathname === '_id') return;
            const opts = schematype.options || {};
            if (opts.ref) {
                paths.push({ path: pathname, ref: String(opts.ref) });
                return;
            }
            if (schematype.caster && schematype.caster.options && schematype.caster.options.ref) {
                paths.push({
                    path: pathname,
                    ref: String(schematype.caster.options.ref)
                });
            }
        });

        return paths;
    }

    /** Monta populate automático + extras do query ?pop= */
    function montarPopulateAutomatico(model, popExtra) {
        const auto = caminhosRefDoSchema(model).map(function (p) {
            return {
                path: p.path,
                select: SELECT_POPULATE_REF[p.ref] || 'descricao nome'
            };
        });

        const extras = String(popExtra || '')
            .split(/[,\s]+/)
            .map(function (s) { return s.trim(); })
            .filter(Boolean);

        const jaTem = new Set(auto.map(function (p) { return p.path; }));
        extras.forEach(function (path) {
            if (!jaTem.has(path)) {
                auto.push({ path: path, select: 'descricao nome tokem' });
                jaTem.add(path);
            }
        });

        return auto;
    }

    /**
     * Converte refs populados em *_descricao (e mantém o id original em string).
     * Ex.: id_nivel_loc1 = "abc" + id_nivel_loc1_descricao = "Doca 1"
     */
    function enriquecerDescricoesRefs(docs, model) {
        const refs = caminhosRefDoSchema(model);
        if (!refs.length) return docs;

        const lista = Array.isArray(docs) ? docs : [docs];
        return lista.map(function (doc) {
            const plain = doc && typeof doc.toObject === 'function' ? doc.toObject() : Object.assign({}, doc);
            refs.forEach(function (r) {
                const val = plain[r.path];
                if (val == null || val === '') {
                    plain[r.path + '_descricao'] = '';
                    return;
                }
                if (typeof val === 'object' && !Array.isArray(val)) {
                    const id = val._id != null ? String(val._id) : '';
                    const desc = String(
                        val.descricao || val.nome || val.apelido || val.tokem || ''
                    ).trim();
                    plain[r.path] = id || val;
                    plain[r.path + '_descricao'] = desc;
                    return;
                }
                if (Array.isArray(val)) {
                    plain[r.path + '_descricao'] = val.map(function (v) {
                        if (v && typeof v === 'object') {
                            return String(v.descricao || v.nome || '').trim();
                        }
                        return '';
                    });
                }
            });
            return plain;
        });
    }

    // GET externo autenticado (espelho do /_bd interno, escopo forçado por conta)
    app.get('/_apisealv3', async (req, res) => {
        try {
            const contaAuth = await autenticarBearerConta(req, res);
            if (!contaAuth) return;

            let { query: obj } = req;
            let collection;
            let populate = '';
            let page = 1;
            let limit = 3500;
            let sort = '_id';
            let findReg = {
                $and: [{ id_conta: req.idConta }]
            };

            // Configuração inicial do modelo e parâmetros básicos
            for (const [index, key] of Object.keys(obj).entries()) {
                const value = obj[key];

                if (key === 'versao') { // Logica de validação de versão
                    return res.status(200).json([]);

                } else if (index === 0) {

                    const modelName = resolverCollectionApi(value);
                    collection = require(`../models/${modelName}`);

                } else { // Verificação dos parâmetros de paginação, limite e populates
                    if (key === 'page') {
                        page = parseInt(value);

                    } else if (key === 'limit') {
                        limit = parseInt(value);

                    } else if (key === 'pop') {
                        populate = value;

                    } else if (key === 'sort') {
                        sort = {
                            [value]: 1
                        };

                    } else if (key === '_sort') {
                        sort = {
                            [value]: -1
                        };

                    } else if (key === 'id_conta') {
                        // Ignora id_conta da query — prevalece o Bearer
                        continue;

                    } else {
                        setFindConditions(key, value, findReg);
                    }
                }
            }

            if (!collection) {
                return res.status(400).json([{
                    error: 'Informe a collection (ex.: ?c=sku | c=item | c=categorias | c=site).'
                }]);
            }

            const populatePaths = montarPopulateAutomatico(collection, populate);

            // Consulta + populate automático dos refs (categoria, locais, etc.)
            let query = collection.find(findReg);
            populatePaths.forEach(function (p) {
                query = query.populate(p);
            });
            const regFind = await query.skip((page - 1) * limit).limit(limit).sort(sort);

            const enriquecidos = enriquecerDescricoesRefs(regFind, collection);
            res.status(200).json(enriquecidos);
        } catch (error) {
            res.status(400).json([{
                error: error.message
            }]);
        }
    });

    // Função para configurar os parâmetros de busca
    function setFindConditions(key, value, findReg) {
        if (key.includes('*in')) {
            const _key = key.replace('*in', '');
            const _obj = JSON.parse(value);
            findReg.$and.push({
                [_key]: {
                    $in: _obj
                }
            });

        } else if (value.includes('*dtP')) {
            const [start, end] = value.replace('*dtP', '').split('|');
            findReg.$and.push({
                [key]: {
                    $gte: moment(start, 'YYYY-MM-DD').startOf('day').toDate(),
                    $lte: moment(end, 'YYYY-MM-DD').endOf('day').toDate()
                }
            });

        } else if (value.includes('*like')) {
            const texto = value.replace('*like', '');
            findReg.$and.push({
                [key]: {
                    $regex: texto,
                    $options: 'i'
                } // i = case insensitive
            });

        } else if (value.includes('*dt')) {
            const date = new Date(value.replace('*dt', ''));
            const startDate = new Date(date);
            const endDate = new Date(date);
            endDate.setDate(endDate.getDate() + 1);
            findReg.$and.push({
                [key]: {
                    $gte: startDate,
                    $lt: endDate
                }
            });

        } else if (typeof value === 'string' && value.startsWith('*gte')) {
            // Ex.: createdAt=*gte2026-10-01T15:00:00.000Z → { createdAt: { $gte: Date } }
            const raw = value.slice(4);
            const parsed = moment(raw);
            const date = parsed.isValid() ? parsed.toDate() : new Date(raw);
            if (!isNaN(date.getTime())) {
                findReg.$and.push({
                    [key]: { $gte: date }
                });
            }

        } else if (typeof value === 'string' && value.startsWith('*gt')) {
            // Ex.: createdAt=*gt2026-10-01T15:00:00.000Z → { createdAt: { $gt: Date } }
            const raw = value.slice(3);
            const parsed = moment(raw);
            const date = parsed.isValid() ? parsed.toDate() : new Date(raw);
            if (!isNaN(date.getTime())) {
                findReg.$and.push({
                    [key]: { $gt: date }
                });
            }

        } else if (!String(value).includes('*')) {
            if (value === 'null') {
                findReg.$and.push({ [key]: null });
            } else {
                findReg.$and.push({ [key]: value });
            }
        }
    }

    // Função auxiliar para atualizar uma posição concluída e seus itens
    async function atualizarPosicaoConcluida(documento) {
        if (!documento)
            return;


        // Descobre o último nível de destino preenchido
        const destinoFinal = documento.id_nivel_loc4_destino || documento.id_nivel_loc3_destino || documento.id_nivel_loc2_destino || documento.id_nivel_loc1_destino || null;

        // Se não tiver destino final definido, não faz nada
        if (!destinoFinal)
            return;


        // Verifica se o destino final é um local que finaliza o processo
        const localDestino = await localizacao.findOne({ _id: destinoFinal }).lean();

        console.log(localDestino.processo_app_destino)

        if (!localDestino || localDestino.processo_app_destino !== 'finaliza') { // Se não for um destino de finalização, não atualiza status/itens/endereço
            return;
        }

        const now = new Date();

        // 1) Atualiza o próprio registro de posição
        documento.status = 'concluido';
        documento.status_data = now;

        // 2) Atualiza o status de destino de todos os itens da movimentação
        if (Array.isArray(documento.itens)) {
            documento.itens = documento.itens.map((it) => ({
                ...it.toObject?.() || it,
                status_destino: 'concluido',
                status_destino_data: now
            }));
        }


        await documento.save();

        // 3) Atualiza o endereço atual dos itens envolvidos
        try {
            const idsItens = (documento.itens || []).map((it) => it.id_item).filter((v) => !!v);

            if (idsItens.length > 0) {
                await item.updateMany({
                    _id: {
                        $in: idsItens
                    }
                }, {
                    $set: {
                        id_nivel_loc1: documento.id_nivel_loc1_destino,
                        id_nivel_loc2: documento.id_nivel_loc2_destino,
                        id_nivel_loc3: documento.id_nivel_loc3_destino,
                        id_nivel_loc4: documento.id_nivel_loc4_destino
                    }
                });
            }
        } catch (errPosicao) {
            console.error('Erro ao atualizar endereços dos itens da posição:', errPosicao);
        }
    }

    // Inventário: sincroniza status do cadastro do item com o status na posição
    // concluido → ativo | pendente → ausente
    // Sem id_item: resolve pela tag + id_conta na collection item
    async function atualizarStatusItensInventario(documento) {
        if (!documento || documento.tipo !== 'inventario') return;
        if (!Array.isArray(documento.itens) || !documento.itens.length) return;

        try {
            // Apenas pendente / concluido; demais status são descartados
            const itensElegiveis = documento.itens.filter((it) => {
                if (!it) return false;
                return it.status === 'pendente' || it.status === 'concluido';
            });

            if (!itensElegiveis.length) return;

            // Resolve id_item ausente pela tag + id_conta
            const semId = itensElegiveis.filter((it) => !it.id_item && it.tag);
            let mapaPorTag = {};

            if (semId.length && documento.id_conta) {
                const tags = [...new Set(semId.map((it) => it.tag))];
                const encontrados = await item.find({
                    id_conta: documento.id_conta,
                    tag: { $in: tags }
                }).select('_id tag').lean();

                mapaPorTag = (encontrados || []).reduce((acc, reg) => {
                    if (reg.tag) acc[reg.tag] = reg._id;
                    return acc;
                }, {});
            }

            const ops = [];

            for (const it of itensElegiveis) {
                const idItem = it.id_item || mapaPorTag[it.tag] || null;
                if (!idItem) continue;

                ops.push({
                    updateOne: {
                        filter: { _id: idItem },
                        update: {
                            $set: {
                                status: it.status === 'concluido' ? 'ativo' : 'ausente'
                            }
                        }
                    }
                });
            }

            if (ops.length) {
                await item.bulkWrite(ops, { ordered: false });
            }
        } catch (errInventario) {
            console.error('Erro ao atualizar status dos itens do inventário:', errInventario);
        }
    }

    // PATCH externo autenticado (espelho do /_bd/:collection interno, escopo forçado por conta)
    app.patch('/_apisealv3/:collection', async (req, res) => {

        res.header('Access-Control-Allow-Origin', '*');

        try {
            const contaAuth = await autenticarBearerConta(req, res);
            if (!contaAuth) return;

            const body = req.body || {};
            const idContaBody = body.id_conta != null && body.id_conta !== ''
                ? String(body.id_conta).trim()
                : '';

            if (idContaBody && idContaBody !== req.idConta) {
                return res.status(403).json({
                    success: false,
                    error: 'id_conta do body diverge do Bearer autenticado.'
                });
            }

            body.id_conta = req.idConta;
            req.body = body;

            const modelName = resolverCollectionApi(req.params.collection);
            const Collection = require(`../models/${modelName}`);

            if (req.body._id) {
                const existente = await Collection.findById(req.body._id).select('id_conta').lean();
                if (existente && String(existente.id_conta || '') !== req.idConta) {
                    return res.status(403).json({
                        success: false,
                        error: 'Documento pertence a outra conta.'
                    });
                }
            }

            let documento = await Collection.findOneAndUpdate(
                { _id: req.body._id, id_conta: req.idConta },
                req.body,
                {
                    upsert: true,
                    new: true
                }
            );

            if (modelName === 'posicao') {


                // A acao ocorre antes de atualizar o registro, entao está sendo sobrescrita abaixa
                //analizar melhor esse ponto, ou já realizar a checagem previamente 
                // await atualizarPosicaoConcluida(documento);

                // Normaliza total_itens / total_concluido / status (legado sem campos)
                try {
                    const { normalizarTotaisPosicao } = require('../helpers/posicaoTotais');
                    const plain = documento.toObject ? documento.toObject() : documento;
                    const totais = normalizarTotaisPosicao(plain);
                    const stOrig = String(documento.status || '').toLowerCase();
                    const deveRecalcStatus = !stOrig || stOrig === 'pendente' || stOrig === 'parcial' || stOrig === 'concluido';
                    const setTotais = {
                        total_itens: totais.total_itens,
                        total_concluido: totais.total_concluido
                    };
                    if (deveRecalcStatus) {
                        setTotais.status = totais.status;
                        setTotais.status_data = new Date();
                    }
                    if (
                        documento.total_itens !== setTotais.total_itens
                        || documento.total_concluido !== setTotais.total_concluido
                        || (deveRecalcStatus && documento.status !== setTotais.status)
                    ) {
                        documento = await Collection.findByIdAndUpdate(
                            documento._id,
                            { $set: setTotais },
                            { new: true }
                        );
                    }
                } catch (eTotais) {
                    console.error('[posicao] normalizar totais:', eTotais && eTotais.message);
                }

                await atualizarStatusItensInventario(documento);

                const Conta = require('../models/conta');
                const contaReg = await Conta.findById(documento.id_conta);


                if (contaReg?.id_api?.trim()) {

                    // Ordens internas de retorno/recebimento: não enviam para o cliente
                    const idDoc = String(documento.id_doc || '');
                    if (idDoc.includes('-RET') || idDoc.includes('-REC')) {
                        console.log('[posicao] Integração omitida (ordem interna):', idDoc);
                        return res.status(200).json(documento);
                    }

                    const url = `${baseUrl}/${contaReg.id_api}/${documento._id}`;

                    try {

                        const response = await axios.get(url, {
                            validateStatus: () => true,
                            timeout: 60000
                        });

                        documento = await Collection.findByIdAndUpdate(
                            documento._id,
                            { $set: { retorno_api: JSON.stringify(response.data) } },
                            { new: true }
                        );

                        return res.status(200).json(documento);

                    } catch (err) {


                        documento = await Collection.findByIdAndUpdate(
                            documento._id,
                            { $set: { retorno_api: err } },
                            { new: true }
                        );

                        return res.status(200).json(documento);
                    }
                } else {
                    return res.status(200).json(documento);
                }

            } else {


                return res.status(200).json(documento);

            }



        } catch (err) {

            console.error('Erro no PATCH /_apisealv3:', err);

            return res.status(400).json({
                error: err.message
            });
        }
    });

    function parseDataApiExterna(raw) {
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

    function minutosEntre(inicio, fim) {
        const a = inicio ? new Date(inicio) : null;
        const b = fim ? new Date(fim) : null;
        if (!a || !b || isNaN(a.getTime()) || isNaN(b.getTime())) return null;
        return Math.max(0, Math.round((b.getTime() - a.getTime()) / 60000));
    }

    function descLocal(map, id) {
        if (!id) return '';
        return map.get(String(id)) || '';
    }

    /**
     * GET /_apisealv3/registros
     * Auth: Bearer <id_conta>
     * Params: data_inicio, data_fim (obrigatórios); epc|tag e/ou id_externo (opcionais)
     * Retorno: leituras agrupadas por item, sem _ids, com descrições de local/gateway/categoria.
     */
    app.get('/_apisealv3/registros', async (req, res) => {
        try {
            const contaAuth = await autenticarBearerConta(req, res);
            if (!contaAuth) return;

            const params = req.query || {};
            const dataInicio = parseDataApiExterna(params.data_inicio || params.desde);
            const dataFim = parseDataApiExterna(params.data_fim || params.ate);

            if (!dataInicio || !dataFim) {
                return res.status(400).json({
                    success: false,
                    error: 'Informe data_inicio e data_fim (ISO ou YYYY-MM-DD HH:mm:ss).'
                });
            }
            if (dataInicio.getTime() > dataFim.getTime()) {
                return res.status(400).json({
                    success: false,
                    error: 'data_inicio não pode ser maior que data_fim.'
                });
            }

            const epc = String(params.epc || params.tag || '').trim();
            const idExterno = String(params.id_externo || params.codigo_externo || '').trim();

            let limite = parseInt(params.limite || params.limit, 10);
            if (!Number.isFinite(limite) || limite <= 0) limite = 5000;
            if (limite > 10000) limite = 10000;

            const Item = require('../models/item');
            const Registro = require('../models/registro');
            const Localizacao = require('../models/localizacao');
            const Gateway = require('../models/gateway');
            const Categoria = require('../models/categoria');

            const filtroReg = {
                id_conta: req.idConta,
                data_registro: { $gte: dataInicio, $lte: dataFim }
            };

            if (epc || idExterno) {
                const filtroItem = { id_conta: req.idConta };
                if (epc) filtroItem.tag = epc;
                if (idExterno) filtroItem.id_externo = idExterno;

                const itensFiltro = await Item.find(filtroItem).select('_id tag').lean();
                const idsItem = (itensFiltro || []).map((i) => String(i._id));
                const tagsItem = (itensFiltro || []).map((i) => String(i.tag || '').trim()).filter(Boolean);

                if (!idsItem.length && !epc) {
                    return res.status(200).json({
                        success: true,
                        filtro: {
                            data_inicio: dataInicio,
                            data_fim: dataFim,
                            epc: epc || null,
                            id_externo: idExterno || null
                        },
                        total_itens: 0,
                        total_leituras: 0,
                        itens: []
                    });
                }

                const orTag = [];
                if (idsItem.length) orTag.push({ id_item: { $in: idsItem } });
                if (epc) orTag.push({ tag: epc });
                else if (tagsItem.length) orTag.push({ tag: { $in: tagsItem } });
                if (orTag.length) filtroReg.$or = orTag;
            }

            const regs = await Registro.find(filtroReg)
                .sort({ data_registro: 1 })
                .limit(limite)
                .lean();

            if (!regs.length) {
                return res.status(200).json({
                    success: true,
                    filtro: {
                        data_inicio: dataInicio,
                        data_fim: dataFim,
                        epc: epc || null,
                        id_externo: idExterno || null
                    },
                    total_itens: 0,
                    total_leituras: 0,
                    itens: []
                });
            }

            const idsItem = [...new Set(regs.map((r) => r.id_item).filter(Boolean).map(String))];
            const tagsSemItem = [...new Set(
                regs.filter((r) => !r.id_item && r.tag).map((r) => String(r.tag).trim())
            )];
            const idsLocal = [...new Set(
                regs.flatMap((r) => [
                    r.id_nivel_loc1, r.id_nivel_loc2, r.id_nivel_loc3, r.id_nivel_loc4
                ]).filter(Boolean).map(String)
            )];
            const idsGateway = [...new Set(regs.map((r) => r.id_gateway).filter(Boolean).map(String))];

            const orItem = [];
            if (idsItem.length) orItem.push({ _id: { $in: idsItem } });
            if (tagsSemItem.length) orItem.push({ tag: { $in: tagsSemItem } });

            const [itensDb, locaisDb, gatewaysDb] = await Promise.all([
                orItem.length
                    ? Item.find({ id_conta: req.idConta, $or: orItem })
                        .select('tag descricao id_externo id_categoria')
                        .lean()
                    : [],
                idsLocal.length
                    ? Localizacao.find({ _id: { $in: idsLocal } }).select('descricao').lean()
                    : [],
                idsGateway.length
                    ? Gateway.find({ _id: { $in: idsGateway } }).select('descricao tokem').lean()
                    : []
            ]);

            const idsCategoria = [...new Set(
                (itensDb || []).map((i) => i.id_categoria).filter(Boolean).map(String)
            )];
            const categoriasDb = idsCategoria.length
                ? await Categoria.find({ _id: { $in: idsCategoria } }).select('descricao').lean()
                : [];

            const itemById = new Map((itensDb || []).map((i) => [String(i._id), i]));
            const itemByTag = new Map(
                (itensDb || []).filter((i) => i.tag).map((i) => [String(i.tag).trim(), i])
            );
            const localById = new Map((locaisDb || []).map((l) => [String(l._id), String(l.descricao || '')]));
            const gatewayById = new Map((gatewaysDb || []).map((g) => [String(g._id), g]));
            const categoriaById = new Map(
                (categoriasDb || []).map((c) => [String(c._id), String(c.descricao || '')])
            );

            const grupos = new Map();

            for (const reg of regs) {
                const itemRef = (reg.id_item && itemById.get(String(reg.id_item)))
                    || (reg.tag && itemByTag.get(String(reg.tag).trim()))
                    || null;
                const chave = itemRef
                    ? String(itemRef._id)
                    : ('tag:' + String(reg.tag || '').trim().toUpperCase());

                if (!grupos.has(chave)) {
                    const idCat = itemRef && itemRef.id_categoria
                        ? String(itemRef.id_categoria)
                        : (reg.id_categoria ? String(reg.id_categoria) : '');
                    grupos.set(chave, {
                        tag: (itemRef && itemRef.tag) || reg.tag || '',
                        id_externo: (itemRef && itemRef.id_externo) || '',
                        descricao: (itemRef && itemRef.descricao) || '',
                        categoria: idCat ? (categoriaById.get(idCat) || '') : '',
                        leituras: []
                    });
                }

                const gw = reg.id_gateway ? gatewayById.get(String(reg.id_gateway)) : null;
                const permanenciaMin = minutosEntre(reg.data_registro, reg.data_permanecia);

                grupos.get(chave).leituras.push({
                    data_inicio: reg.data_registro || null,
                    data_fim: reg.data_permanecia || null,
                    permanencia_minutos: permanenciaMin,
                    permanencia: permanenciaMin != null ? (permanenciaMin + ' min') : '—',
                    status: reg.status || '',
                    local: {
                        nivel1: descLocal(localById, reg.id_nivel_loc1),
                        nivel2: descLocal(localById, reg.id_nivel_loc2),
                        nivel3: descLocal(localById, reg.id_nivel_loc3),
                        nivel4: descLocal(localById, reg.id_nivel_loc4)
                    },
                    gateway: gw
                        ? {
                            descricao: String(gw.descricao || ''),
                            tokem: String(gw.tokem || '')
                        }
                        : {
                            descricao: '',
                            tokem: ''
                        }
                });
            }

            const itens = Array.from(grupos.values()).map((g) => {
                g.leituras.sort(function (a, b) {
                    const ta = a.data_inicio ? new Date(a.data_inicio).getTime() : 0;
                    const tb = b.data_inicio ? new Date(b.data_inicio).getTime() : 0;
                    return ta - tb;
                });
                g.total_leituras = g.leituras.length;
                return g;
            });

            itens.sort(function (a, b) {
                const ta = a.leituras.length && a.leituras[a.leituras.length - 1].data_inicio
                    ? new Date(a.leituras[a.leituras.length - 1].data_inicio).getTime()
                    : 0;
                const tb = b.leituras.length && b.leituras[b.leituras.length - 1].data_inicio
                    ? new Date(b.leituras[b.leituras.length - 1].data_inicio).getTime()
                    : 0;
                return tb - ta;
            });

            const totalLeituras = itens.reduce((acc, it) => acc + (it.total_leituras || 0), 0);

            return res.status(200).json({
                success: true,
                filtro: {
                    data_inicio: dataInicio,
                    data_fim: dataFim,
                    epc: epc || null,
                    id_externo: idExterno || null
                },
                total_itens: itens.length,
                total_leituras: totalLeituras,
                itens: itens
            });
        } catch (err) {
            console.error('[/_apisealv3/registros] erro:', err);
            return res.status(500).json({
                success: false,
                error: err && err.message ? err.message : 'Erro ao consultar registros'
            });
        }
    });

    function strTrim(v) {
        return v == null ? '' : String(v).trim();
    }

    /**
     * Upsert por descricao + id_conta.
     * opts.extraSet: campos a setar/atualizar
     * opts.id_nivel: parent (localizacao / categoria_item)
     */
    async function upsertPorDescricao(Model, idConta, descricao, opts) {
        opts = opts || {};
        const desc = strTrim(descricao);
        if (!desc) {
            return { id: '', descricao: '', acao: 'ignorado' };
        }

        let doc = await Model.findOne({ id_conta: idConta, descricao: desc });
        if (doc) {
            const set = Object.assign({}, opts.extraSet || {});
            if (opts.id_nivel != null && opts.id_nivel !== '') {
                set.id_nivel = opts.id_nivel;
            }
            const keys = Object.keys(set);
            if (keys.length) {
                keys.forEach(function (k) {
                    if (set[k] !== undefined) doc[k] = set[k];
                });
                await doc.save();
                return { id: String(doc._id), descricao: desc, acao: 'atualizado' };
            }
            return { id: String(doc._id), descricao: desc, acao: 'existente' };
        }

        const payload = Object.assign({
            id_conta: idConta,
            descricao: desc,
            ativo: 1
        }, opts.extraSet || {});
        if (opts.id_nivel != null && opts.id_nivel !== '') {
            payload.id_nivel = opts.id_nivel;
        }

        doc = await Model.create(payload);
        return { id: String(doc._id), descricao: desc, acao: 'criado' };
    }

    /**
     * Inclusão/atualização simplificada de SKU (Item).
     * POST /_apisealv3/sku
     * Body: objeto único ou { itens: [...] } / array
     */
    app.post('/_apisealv3/sku', async (req, res) => {
        try {
            const contaAuth = await autenticarBearerConta(req, res);
            if (!contaAuth) return;

            const Item = require('../models/item');
            const Categoria = require('../models/categoria');
            const CategoriaItem = require('../models/categoria_item');
            const Localizacao = require('../models/localizacao');

            let lista = [];
            const body = req.body || {};
            if (Array.isArray(body)) {
                lista = body;
            } else if (Array.isArray(body.itens)) {
                lista = body.itens;
            } else if (Array.isArray(body.skus)) {
                lista = body.skus;
            } else if (body && typeof body === 'object') {
                lista = [body];
            }

            if (!lista.length) {
                return res.status(400).json({
                    success: false,
                    error: 'Envie um objeto ou array de SKUs.'
                });
            }

            const resultados = [];

            for (let i = 0; i < lista.length; i++) {
                const row = lista[i] || {};
                const detalhe = {
                    indice: i,
                    acao_item: '',
                    tag: strTrim(row.tag),
                    codigo_externo: strTrim(row.codigo_externo),
                    categoria: null,
                    categoria_item: null,
                    locais: {},
                    item: null,
                    erros: []
                };

                try {
                    const tag = strTrim(row.tag);
                    if (!tag) {
                        detalhe.erros.push('tag é obrigatória');
                        detalhe.acao_item = 'erro';
                        resultados.push(detalhe);
                        continue;
                    }

                    // 1) Categoria (item master) por descricao → labels + ean
                    const descCategoria = strTrim(row.descricao);
                    const extraCat = {};
                    if (row.ean != null) extraCat.ean = strTrim(row.ean);
                    if (row.label1 != null) extraCat.labelInf1 = strTrim(row.label1);
                    if (row.label2 != null) extraCat.labelInf2 = strTrim(row.label2);
                    if (row.label3 != null) extraCat.labelInf3 = strTrim(row.label3);
                    if (row.label4 != null) extraCat.labelInf4 = strTrim(row.label4);

                    const catRes = await upsertPorDescricao(
                        Categoria,
                        req.idConta,
                        descCategoria,
                        { extraSet: extraCat }
                    );
                    detalhe.categoria = catRes;

                    // 2) CategoriaItem (campo "categoria")
                    const catItemRes = await upsertPorDescricao(
                        CategoriaItem,
                        req.idConta,
                        row.categoria,
                        {}
                    );
                    detalhe.categoria_item = catItemRes;

                    // 3) Locais (site) nível 1→4, encadeando id_nivel
                    const niveisLoc = [
                        { campo: 'loc_nivel1', key: 'nivel1' },
                        { campo: 'loc_nivel2', key: 'nivel2' },
                        { campo: 'loc_nivel3', key: 'nivel3' },
                        { campo: 'loc_nivel4', key: 'nivel4' }
                    ];
                    let idNivelPai = null;
                    const idsLoc = { id_nivel_loc1: '', id_nivel_loc2: '', id_nivel_loc3: '', id_nivel_loc4: '' };

                    for (let n = 0; n < niveisLoc.length; n++) {
                        const meta = niveisLoc[n];
                        const descLoc = strTrim(row[meta.campo]);
                        if (!descLoc) {
                            detalhe.locais[meta.key] = { id: '', descricao: '', acao: 'ignorado' };
                            idNivelPai = null;
                            continue;
                        }
                        const locRes = await upsertPorDescricao(
                            Localizacao,
                            req.idConta,
                            descLoc,
                            { id_nivel: idNivelPai || null }
                        );
                        detalhe.locais[meta.key] = locRes;
                        idsLoc['id_nivel_loc' + (n + 1)] = locRes.id || '';
                        idNivelPai = locRes.id || null;
                    }

                    // 4) Item por tag na conta
                    const setItem = {
                        id_conta: req.idConta,
                        tag: tag,
                        tag_secundaria: strTrim(row.tag_secundaria),
                        id_externo: strTrim(row.codigo_externo),
                        descricao: descCategoria,
                        inf_compl1: strTrim(row.inf_compl1),
                        inf_compl2: strTrim(row.inf_compl2),
                        inf_compl3: strTrim(row.inf_compl3),
                        inf_compl4: strTrim(row.inf_compl4),
                        id_categoria: catRes.id || '',
                        id_categoria_reg1: catItemRes.id || '',
                        id_nivel_loc1: idsLoc.id_nivel_loc1,
                        id_nivel_loc2: idsLoc.id_nivel_loc2,
                        id_nivel_loc3: idsLoc.id_nivel_loc3,
                        id_nivel_loc4: idsLoc.id_nivel_loc4,
                        status: 'ativo'
                    };

                    let itemDoc = await Item.findOne({ id_conta: req.idConta, tag: tag });
                    if (itemDoc) {
                        Object.keys(setItem).forEach(function (k) {
                            if (k === 'id_conta' || k === 'tag') return;
                            // Não apaga vínculos existentes se payload veio vazio
                            if (setItem[k] === '' && String(itemDoc[k] || '') !== '') {
                                if (
                                    k.indexOf('id_nivel_loc') === 0
                                    || k.indexOf('id_categoria') === 0
                                ) {
                                    return;
                                }
                            }
                            itemDoc[k] = setItem[k];
                        });
                        if (catRes.id) itemDoc.id_categoria = catRes.id;
                        if (catItemRes.id) itemDoc.id_categoria_reg1 = catItemRes.id;
                        await itemDoc.save();
                        detalhe.acao_item = 'atualizado';
                    } else {
                        itemDoc = await Item.create(setItem);
                        detalhe.acao_item = 'criado';
                    }

                    detalhe.item = {
                        tag: itemDoc.tag,
                        codigo_externo: itemDoc.id_externo || '',
                        descricao: itemDoc.descricao || '',
                        tag_secundaria: itemDoc.tag_secundaria || '',
                        categoria: catRes.descricao || '',
                        categoria_item: catItemRes.descricao || '',
                        loc_nivel1: (detalhe.locais.nivel1 && detalhe.locais.nivel1.descricao) || '',
                        loc_nivel2: (detalhe.locais.nivel2 && detalhe.locais.nivel2.descricao) || '',
                        loc_nivel3: (detalhe.locais.nivel3 && detalhe.locais.nivel3.descricao) || '',
                        loc_nivel4: (detalhe.locais.nivel4 && detalhe.locais.nivel4.descricao) || ''
                    };
                } catch (errRow) {
                    detalhe.acao_item = 'erro';
                    detalhe.erros.push(errRow && errRow.message ? errRow.message : String(errRow));
                }

                resultados.push(detalhe);
            }

            const resumo = {
                criados: resultados.filter(function (r) { return r.acao_item === 'criado'; }).length,
                atualizados: resultados.filter(function (r) { return r.acao_item === 'atualizado'; }).length,
                erros: resultados.filter(function (r) { return r.acao_item === 'erro'; }).length
            };

            return res.status(200).json({
                success: true,
                resumo: resumo,
                resultados: resultados
            });
        } catch (err) {
            console.error('[/_apisealv3/sku] erro:', err);
            return res.status(500).json({
                success: false,
                error: err && err.message ? err.message : 'Erro ao incluir SKUs'
            });
        }
    });

    // Demais rotas deste arquivo espelham default.js (/_bd, limpa_base, localizacao…).
    // Não registrar aqui para evitar colisão com o CRUD interno.
    return;

    app.patch('/_bd_BKP/:collection', async (req, res) => {

        console.log(JSON.stringify(req.body))
        const collection = require('../models/' + req.params.collection);

        res.header("Access-Control-Allow-Origin", "*");

        try {

            const documento = await collection.findOneAndUpdate({
                _id: req.body._id
            }, req.body, {
                upsert: true,
                new: true
            });
            console.log(documento);

            // Regras específicas para POSIÇÃO
            if (req.params.collection === 'posicao') {
                await atualizarPosicaoConcluida(documento);
                await atualizarStatusItensInventario(documento);

                const Conta = require("../models/conta");
                const conta = await Conta.findById(documento.id_conta);

                if (conta && conta.id_api && conta.id_api.trim() !== '') {
                    try {
                        const url = `${baseUrl}/${conta.id_api
                            }/${documento._id
                            }`;
                        console.log('Chamando API externa:', url);

                        const response = await axios.get(url);
                        console.log('Retorno API externa:', response.status, JSON.stringify(response.data));

                    } catch (err) {
                        console.log(err);
                        let _er = err.response?.data || err.message
                        console.log(_er.resposta.data.message);

                        req.body.retorno_api = _er.resposta.data.message;
                        await collection.findOneAndUpdate({
                            _id: req.body._id
                        }, req.body, {
                            upsert: true,
                            new: true
                        });

                        console.log('Erro ao chamar API externa:', err.response?.data || err.message);
                    }
                }
            }

            return res.status(200).send(documento);
        } catch (err) {
            console.log(err)
            return res.status(400).send([{
                error: err
            }]);
        }
    });



    app.delete('/_bd/:collection/:field/:value', async (req, res) => {
        const collection = require('../models/' + req.params.collection);

        res.header("Access-Control-Allow-Origin", "*");

        try {
            const query = {};
            query[req.params.field] = req.params.value;

            const result = await collection.deleteMany(query);
            if (result) {
                console.log(result);
                return res.status(200).send(result);
            } else {
                return res.status(200).send([]);
                // return res.status(404).send({ error: "Documento não encontrado" });
            }
        } catch (err) {
            console.log(err);
            return res.status(400).send([{
                error: err
            }]);
        }
    });

    app.delete('/_bd/:collection/:field1/:value1/:field2/:value2', async (req, res) => {
        const collection = require('../models/' + req.params.collection);
        res.header("Access-Control-Allow-Origin", "*");

        try {
            const query = {};
            query[req.params.field1] = req.params.value1;
            query[req.params.field2] = req.params.value2;

            const result = await collection.deleteMany(query);

            if (result && result.deletedCount > 0) {
                console.log(result);
                return res.status(200).send(result);
            } else {
                return res.status(200).send([]); // nenhum documento encontrado
            }
        } catch (err) {
            console.log(err);
            return res.status(400).send([{
                error: err.message || err
            }]);
        }
    });

    app.get('/_bd/limpa_base_antiga/:id_conta/:full', async (req, res) => {

        const { id_conta, full } = req.params;

        const _categoria_item = require('../models/categoria_item');
        const _categoria = require('../models/categoria');
        const _gateway = require('../models/gateway');
        const _item = require('../models/item');
        const _localizacao_planta = require('../models/localizacao_planta');
        const _localizacao = require('../models/localizacao');
        const _maquinas = require('../models/maquinas');
        const _movimentacao_item = require('../models/movimentacao_item');
        const _movimentacao_itens_base = require('../models/movimentacao_itens_base');
        const _movimentacao_mov = require('../models/movimentacao_mov');
        const _movimentacao_processo = require('../models/movimentacao_processo');
        const _movimentacao = require('../models/movimentacao');
        const _registro = require('../models/registro');

        if (full === 'true' || full === '1') {
            await _categoria_item.deleteMany({ id_conta });
            await _categoria.deleteMany({ id_conta });
            await _gateway.deleteMany({ id_conta });
            await _item.deleteMany({ id_conta });
            await _localizacao_planta.deleteMany({ id_conta });
            await _localizacao.deleteMany({ id_conta });
            await _maquinas.deleteMany({ id_conta });
        }

        await _movimentacao_item.deleteMany({ id_conta });
        await _movimentacao_itens_base.deleteMany({ id_conta });
        await _movimentacao_mov.deleteMany({ id_conta });
        await _movimentacao_processo.deleteMany({ id_conta });
        await _movimentacao.deleteMany({ id_conta });
        await _registro.deleteMany({ id_conta });

        res.json({
            sucesso: true,
            id_conta,
            limpeza_completa: full === 'true' || full === '1'
        });


    })

    app.get('/_bd/limpa_base/:id_conta/:full', async (req, res) => {

        const { id_conta, full } = req.params;

        const _alerta = require('../models/alerta');
        const _associacao = require('../models/associacao');
        const _associacao_reg = require('../models/associacao_reg');
        const _categoria = require('../models/categoria');
        const _categoria_item = require('../models/categoria_item');
        // const _colaborador = require('../models/colaborador');
        const _funcao = require('../models/funcao');
        const _fusos = require('../models/fusos');
        const _gateway = require('../models/movimentacao_itens_base');
        const _interacao = require('../models/interacao');
        const _item = require('../models/item');
        const _localizacao = require('../models/localizacao');
        const _localizacao_planta = require('../models/localizacao_planta');
        const _maquinas = require('../models/maquinas');

        const _movimentacao = require('../models/movimentacao');
        const _movimentacao_item = require('../models/movimentacao_item');
        const _movimentacao_itens_base = require('../models/movimentacao_itens_base');
        const _movimentacao_mov = require('../models/movimentacao_mov');
        const _movimentacao_mov_item = require('../models/movimentacao_mov_item');
        const _movimentacao_processo = require('../models/movimentacao_processo');
        const _posicao = require('../models/posicao');
        const _processos = require('../models/processos');
        const _registro = require('../models/registro');
        const _registro_colaborador = require('../models/registro_colaborador');


        if (full === 'true' || full === '1') {
            await _alerta.deleteMany({ id_conta });
            await _associacao.deleteMany({ id_conta });
            await _categoria.deleteMany({ id_conta });
            await _categoria_item.deleteMany({ id_conta });
            // await _colaborador.deleteMany({ id_conta });
            await _funcao.deleteMany({ id_conta });
            await _fusos.deleteMany({ id_conta });
            await _gateway.deleteMany({ id_conta });
            await _interacao.deleteMany({ id_conta });
            await _item.deleteMany({ id_conta });
            await _localizacao.deleteMany({ id_conta });
            await _localizacao_planta.deleteMany({ id_conta });
            await _maquinas.deleteMany({ id_conta });
        }

        await _associacao_reg.deleteMany({ id_conta });
        await _movimentacao.deleteMany({ id_conta });
        await _movimentacao_item.deleteMany({ id_conta });
        await _movimentacao_itens_base.deleteMany({ id_conta });
        await _movimentacao_mov.deleteMany({ id_conta });
        await _movimentacao_mov_item.deleteMany({ id_conta });
        await _movimentacao_processo.deleteMany({ id_conta });
        await _posicao.deleteMany({ id_conta });
        await _processos.deleteMany({ id_conta });
        await _registro.deleteMany({ id_conta });
        await _registro_colaborador.deleteMany({ id_conta });

        res.json({
            sucesso: true,
            id_conta,
            limpeza_completa: full === 'true' || full === '1'
        });


    })


    // Função para gerar expressão regular com sensibilidade a diacríticos
    function diacriticSensitiveRegex(string = '') {


        return string.replace(/a/g, '[a,á,à,ä,â]').replace(/A/g, '[A,a,á,à,ä,â]').replace(/e/g, '[e,é,ë,è]').replace(/E/g, '[E,e,é,ë,è]').replace(/i/g, '[i,í,ï,ì]').replace(/I/g, '[I,i,í,ï,ì]').replace(/o/g, '[o,ó,ö,ò]').replace(/O/g, '[O,o,ó,ö,ò]').replace(/u/g, '[u,ü,ú,ù]').replace(/U/g, '[U,u,ü,ú,ù]');
    }


    app.get('/localizacao/com-planta/:id_conta', async (req, res) => {
        try {
            const { id_conta } = req.params;

            const locais = await localizacao.aggregate([
                {
                    $match: {
                        id_conta: id_conta,
                        'areasData.points': {
                            $exists: true,
                            $not: {
                                $size: 0
                            }
                        }
                    }
                },
                // 🔹 Faz join com o nível pai (auto-lookup na própria collection)
                {
                    $lookup: {
                        from: 'localizacaos', // nome da coleção (plural do model Localizacao)
                        localField: 'id_nivel',
                        foreignField: '_id',
                        as: 'nivel_info'
                    }
                }, {
                    $unwind: {
                        path: '$nivel_info',
                        preserveNullAndEmptyArrays: true // mantém mesmo se não tiver nível pai
                    }
                }, {
                    $project: {
                        _id: 1,
                        descricao: 1,
                        id_conta: 1,
                        areasData: 1,
                        tag: 1,
                        nivel_id: '$nivel_info._id',
                        nivel_descricao: '$nivel_info.descricao'
                    }
                }
            ]);

            // 🔹 Conta apenas itens com status ativo
            const results = await Promise.all(locais.map(async (loc) => {
                const totalItens = await item.countDocuments({
                    id_conta: id_conta, status: 'ativo', // ✅ apenas itens ativos
                    $expr: {
                        $or: [
                            {
                                $eq: ['$id_nivel_loc4', loc._id]
                            },
                            {
                                $and: [
                                    {
                                        $ne: [
                                            '$id_nivel_loc4', {
                                                $type: 'missing'
                                            }
                                        ]
                                    }, {
                                        $eq: ['$id_nivel_loc3', loc._id]
                                    }
                                ]
                            },
                            {
                                $and: [
                                    {
                                        $in: [
                                            '$id_nivel_loc4',
                                            [
                                                null, ""
                                            ]
                                        ]
                                    }, {
                                        $eq: ['$id_nivel_loc3', loc._id]
                                    }
                                ]
                            },
                            {
                                $and: [
                                    {
                                        $in: [
                                            '$id_nivel_loc4',
                                            [
                                                null, ""
                                            ]
                                        ]
                                    }, {
                                        $in: [
                                            '$id_nivel_loc3',
                                            [
                                                null, ""
                                            ]
                                        ]
                                    }, {
                                        $eq: ['$id_nivel_loc2', loc._id]
                                    }
                                ]
                            }, {
                                $and: [
                                    {
                                        $in: [
                                            '$id_nivel_loc4',
                                            [
                                                null, ""
                                            ]
                                        ]
                                    }, {
                                        $in: [
                                            '$id_nivel_loc3',
                                            [
                                                null, ""
                                            ]
                                        ]
                                    }, {
                                        $in: [
                                            '$id_nivel_loc2',
                                            [
                                                null, ""
                                            ]
                                        ]
                                    }, {
                                        $eq: ['$id_nivel_loc1', loc._id]
                                    }
                                ]
                            }
                        ]
                    }
                });

                return {
                    ...loc,
                    total_itens: totalItens
                };
            }));

            res.json(results);

        } catch (err) {
            console.error(err);
            res.status(500).json({ error: 'Erro ao buscar localizações com planta' });
        }
    });


    app.get('/localizacao/subniveis/:id_nivel', async (req, res) => {
        try {
            const { id_nivel } = req.params;

            // 🔹 Nível 1: localizações diretamente vinculadas ao id_nivel informado
            const nivel1 = await localizacao.find({ id_nivel }).lean();

            // 🔹 Extrai os IDs dessas localizações
            const idsNivel1 = nivel1.map(l => l._id);

            // 🔹 Nível 2: localizações que têm id_nivel entre os IDs do nível 1
            const nivel2 = await localizacao.find({
                id_nivel: {
                    $in: idsNivel1
                }
            }).lean();

            const idsNivel2 = nivel2.map(l => l._id);

            // 🔹 Nível 3 (opcional, se quiser dois níveis abaixo do original)
            const nivel3 = await localizacao.find({
                id_nivel: {
                    $in: idsNivel2
                }
            }).lean();

            // 🔹 Junta tudo em um array, mantendo o original e os dois níveis abaixo
            const all = [
                ...nivel1,
                ...nivel2,
                ...nivel3
            ];

            res.json({ id_nivel_origem: id_nivel, total: all.length, niveis: all });

        } catch (err) {
            console.error('Erro ao buscar subníveis:', err);
            res.status(500).json({ error: 'Erro ao buscar localizações e subníveis' });
        }
    });

    app.get('/localizacao/com-areas/:id_conta', async (req, res) => {
        try {
            const { id_conta } = req.params;

            const locais = await localizacao.aggregate([
                {
                    $match: {
                        id_conta: id_conta,
                        'areasData.pointsLatLng': {
                            $exists: true,
                            $not: {
                                $size: 0
                            }
                        }
                    }
                },
                // 🔹 Faz join com o nível pai (auto-lookup na própria collection)
                {
                    $lookup: {
                        from: 'localizacaos', // nome da collection (plural do model Localizacao)
                        localField: 'id_nivel',
                        foreignField: '_id',
                        as: 'nivel_info'
                    }
                }, {
                    $unwind: {
                        path: '$nivel_info',
                        preserveNullAndEmptyArrays: true
                    }
                }, {
                    $project: {
                        _id: 1,
                        descricao: 1,
                        id_conta: 1,
                        areasData: 1,
                        tag: 1,
                        nivel_id: '$nivel_info._id',
                        nivel_descricao: '$nivel_info.descricao'
                    }
                }
            ]);

            // 🔹 Conta apenas itens com status ativo vinculados a cada local
            const results = await Promise.all(locais.map(async (loc) => {
                const totalItens = await item.countDocuments({
                    id_conta: id_conta, status: 'ativo', // ✅ só conta itens ativos
                    $expr: {
                        $or: [
                            {
                                $eq: ['$id_nivel_loc4', loc._id]
                            },
                            {
                                $and: [
                                    {
                                        $ne: [
                                            '$id_nivel_loc4', {
                                                $type: 'missing'
                                            }
                                        ]
                                    }, {
                                        $eq: ['$id_nivel_loc3', loc._id]
                                    }
                                ]
                            },
                            {
                                $and: [
                                    {
                                        $in: [
                                            '$id_nivel_loc4',
                                            [
                                                null, ""
                                            ]
                                        ]
                                    }, {
                                        $eq: ['$id_nivel_loc3', loc._id]
                                    }
                                ]
                            },
                            {
                                $and: [
                                    {
                                        $in: [
                                            '$id_nivel_loc4',
                                            [
                                                null, ""
                                            ]
                                        ]
                                    }, {
                                        $in: [
                                            '$id_nivel_loc3',
                                            [
                                                null, ""
                                            ]
                                        ]
                                    }, {
                                        $eq: ['$id_nivel_loc2', loc._id]
                                    }
                                ]
                            }, {
                                $and: [
                                    {
                                        $in: [
                                            '$id_nivel_loc4',
                                            [
                                                null, ""
                                            ]
                                        ]
                                    }, {
                                        $in: [
                                            '$id_nivel_loc3',
                                            [
                                                null, ""
                                            ]
                                        ]
                                    }, {
                                        $in: [
                                            '$id_nivel_loc2',
                                            [
                                                null, ""
                                            ]
                                        ]
                                    }, {
                                        $eq: ['$id_nivel_loc1', loc._id]
                                    }
                                ]
                            }
                        ]
                    }
                });

                return {
                    ...loc,
                    total_itens: totalItens
                };
            }));

            res.json(results);

        } catch (err) {
            console.error(err);
            res.status(500).json({ error: 'Erro ao buscar localizações com áreas' });
        }
    });

    app.get('/_bd/skus/percentual-por-item/:id_conta', async (req, res) => {
        try {
            const { id_conta } = req.params;

            const pipeline = [
                {
                    $match: {
                        id_conta
                    }
                },
                {
                    $group: {
                        _id: '$id_categoria',
                        total_skus: {
                            $sum: 1
                        }
                    }
                },
                {
                    $lookup: {
                        from: 'categorias',
                        localField: '_id',
                        foreignField: '_id',
                        as: 'item_principal'
                    }
                },
                {
                    $unwind: {
                        path: '$item_principal',
                        preserveNullAndEmptyArrays: true
                    }
                }, {
                    $project: {
                        _id: 0,
                        id_item_principal: '$_id',
                        descricao: {
                            $ifNull: ['$item_principal.descricao', 'Sem item vinculado']
                        },
                        total_skus: 1
                    }
                }, {
                    $sort: {
                        total_skus: -1,
                        descricao: 1
                    }
                }
            ];

            const ranking = await item.aggregate(pipeline);
            const totalSkus = ranking.reduce((soma, atual) => soma + atual.total_skus, 0);

            const totalSemVinculo = ranking.filter((registro) => !registro.id_item_principal).reduce((soma, atual) => soma + atual.total_skus, 0);

            const totalVinculados = totalSkus - totalSemVinculo;

            return res.status(200).json({
                success: true,
                id_conta,
                total_skus: totalSkus,
                total_vinculados: totalVinculados,
                total_sem_vinculo: totalSemVinculo,
                percentual_vinculados: totalSkus > 0 ? Number(
                    ((totalVinculados / totalSkus) * 100).toFixed(2)
                ) : 0,
                percentual_sem_vinculo: totalSkus > 0 ? Number(
                    ((totalSemVinculo / totalSkus) * 100).toFixed(2)
                ) : 0,
                itens: ranking.map((registro) => ({
                    ...registro,
                    percentual: totalSkus > 0 ? Number(
                        ((registro.total_skus / totalSkus) * 100).toFixed(2)
                    ) : 0
                }))
            });
        } catch (err) {
            console.error('Erro ao listar percentual de SKUs por item:', err);
            return res.status(500).json({ success: false, error: 'Erro ao listar percentual de SKUs por item' });
        }
    });

    // Zera vinculos_device dos itens (por conta; opcionalmente um item)
    app.get('/_bd/item/zerar-vinculos-device', async (req, res) => {
        try {
            const { id_conta } = req.query;

            const filtro = {};
            if (id_conta) filtro.id_conta = id_conta;

            const result = await item.updateMany(filtro, {
                $set: { vinculos_device: [] }
            });

            return res.json({
                success: true,
                matched: result.matchedCount != null ? result.matchedCount : result.n,
                modified: result.modifiedCount != null ? result.modifiedCount : result.nModified
            });
        } catch (err) {
            console.error('Erro ao zerar vinculos_device dos itens:', err);
            return res.status(500).json({
                success: false,
                error: err.message
            });
        }
    });

}
