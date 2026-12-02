const mongoose = require('mongoose');
const shortid = require('shortid');

/**
 * Snapshot do board de rastreamento (mesmo formato gerado pelo fluxo homologado).
 * Persistido por /_bd/tracking; o front só visualiza.
 */
const TrackingRastreamentoSchema = new mongoose.Schema({
    _id: { type: String, default: shortid.generate },
    id_conta: { type: String, ref: 'Conta' },
    id_fluxo: { type: String, ref: 'TrackingFluxo' },
    id_item: { type: String, ref: 'Item' },
    id_categoria: { type: String, ref: 'Categoria' },
    tag: { type: String },

    chave: { type: String },
    ciclo: { type: Number, default: 1 },
    titulo: { type: String },
    sequence: { type: String },
    fluxoDescricao: { type: String },

    statusGeral: { type: String, default: '' },
    pct: { type: Number, default: 0 },
    visitadas: { type: Number, default: 0 },
    totalEtapas: { type: Number, default: 0 },
    etapaAtualIdx: { type: Number, default: -1 },
    temDesvio: { type: Boolean, default: false },

    etapas: { type: Array, default: [] },
    cliquePdi: { type: mongoose.Schema.Types.Mixed, default: null },

    ultimaLeitura: { type: Date },
    ultimaLeituraLabel: { type: String },

    ids_registros: { type: [String], default: [] },
    aberto: { type: Boolean, default: true },
    encerrado_ausencia: { type: Boolean, default: false }

}, {
    versionKey: false,
    timestamps: true
});

TrackingRastreamentoSchema.index({ id_conta: 1, chave: 1 }, { unique: true });
TrackingRastreamentoSchema.index({ id_conta: 1, tag: 1, aberto: 1 });
TrackingRastreamentoSchema.index({ id_conta: 1, ultimaLeitura: -1 });
TrackingRastreamentoSchema.index({ id_conta: 1, id_fluxo: 1, ultimaLeitura: -1 });
TrackingRastreamentoSchema.index({ aberto: 1, updatedAt: 1 });

module.exports = mongoose.model('TrackingRastreamento', TrackingRastreamentoSchema);
