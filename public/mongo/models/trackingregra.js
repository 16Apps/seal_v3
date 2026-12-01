const mongoose = require('mongoose');
const shortid = require('shortid');

const TrackingRegraSchema = new mongoose.Schema({
    _id: { type: String, default: shortid.generate },
    id_conta: { type: String, ref: 'Conta' },
    ativo: { type: Number, enum: [0, 1], default: 1 },
    descricao: { type: String },

    janela_analise: { type: Number, default: 0 },
    gordura_percentual: { type: Number, default: 0 },
    minima_rssi: { type: Number, default: 0 },
    tolerancia_sem_leitura: { type: Number, default: 0 },

    /** Quantas vitórias consecutivas de janela para trocar endereço (default 2 = anti-flap). Use 1 em portal de passagem rápida. */
    vitorias_para_troca: { type: Number, default: 2 },
    /** Prioridade da regra: se o desafiante tiver prioridade maior que o campeão, troca com 1 vitória e ignora gordura. */
    prioridade: { type: Number, default: 0 },

}, {
    versionKey: false
});

module.exports = mongoose.model('TrackingRegra', TrackingRegraSchema);
