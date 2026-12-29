const express = require('express');
const mongoose = require('mongoose');
const Schema = mongoose.Schema;

const LIMITE_VIDEO = '8mb';
const CONTENT_AVI = 'video/x-msvideo';

const storeVideo = mongoose.models.storeVideo || mongoose.model('storeVideo', new Schema({
  tokem: { type: String, index: true },
  id_registro: { type: String, index: true },
  origem: { type: String, default: 'esp32' },
  frames: { type: Number },
  duracao_ms: { type: Number },
  bytes: { type: Number },
  video: {
    data: Buffer,
    contentType: { type: String, default: CONTENT_AVI }
  }
}, {
  versionKey: false,
  timestamps: true
}));

function normalizarTokem(valor) {
  return String(valor || '').replace(/[:-]/g, '').trim().toUpperCase();
}

function ehAvi(buffer) {
  return Buffer.isBuffer(buffer) &&
    buffer.length >= 12 &&
    buffer.slice(0, 4).toString('ascii') === 'RIFF' &&
    buffer.slice(8, 12).toString('ascii') === 'AVI ';
}

function bufferDeBase64(valor) {
  const texto = String(valor || '').trim();
  if (!texto) return null;
  const base64 = texto.indexOf(',') >= 0 ? texto.split(',')[1] : texto;
  try {
    return Buffer.from(base64, 'base64');
  } catch (e) {
    return null;
  }
}

function lerJsonOuRaw(req, res, next) {
  const tipo = String(req.headers['content-type'] || '').toLowerCase();
  if (tipo.indexOf('application/json') === 0) return next();
  return express.raw({ type: () => true, limit: LIMITE_VIDEO })(req, res, next);
}

function extrairVideo(req) {
  if (Buffer.isBuffer(req.body) && req.body.length) {
    return req.body;
  }

  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const item = Array.isArray(body) ? (body[0] || {}) : body;
  return bufferDeBase64(item.video || item.avi || item.arquivo);
}

function metadados(req) {
  const body = (!Buffer.isBuffer(req.body) && req.body && typeof req.body === 'object')
    ? (Array.isArray(req.body) ? (req.body[0] || {}) : req.body)
    : {};

  return {
    tokem: normalizarTokem(req.query.tokem || body.tokem || req.headers['x-tokem']),
    id_registro: String(req.query.id_registro || body.id_registro || req.headers['x-id-registro'] || '').trim(),
    origem: String(req.query.origem || body.origem || 'esp32').trim() || 'esp32',
    frames: Number(req.query.frames || body.frames || 0) || undefined,
    duracao_ms: Number(req.query.duracao_ms || body.duracao_ms || 0) || undefined
  };
}

module.exports = (app) => {

  app.post('/video/save', lerJsonOuRaw, async (req, res) => {
    try {
      const buffer = extrairVideo(req);
      if (!buffer || !buffer.length) {
        return res.status(400).json({
          ok: false,
          error: 'Envie o AVI em binário (video/x-msvideo) ou JSON com campo video em base64.'
        });
      }

      if (!ehAvi(buffer)) {
        return res.status(400).json({
          ok: false,
          error: 'Arquivo inválido. Esperado AVI/MJPEG da ESP32.'
        });
      }

      const meta = metadados(req);
      const doc = await storeVideo.create({
        tokem: meta.tokem || undefined,
        id_registro: meta.id_registro || undefined,
        origem: meta.origem,
        frames: meta.frames,
        duracao_ms: meta.duracao_ms,
        bytes: buffer.length,
        video: {
          data: buffer,
          contentType: CONTENT_AVI
        }
      });

      const io = req.app.get('io');
      if (io) {
        io.emit('camera_video', {
          id_video: String(doc._id),
          tokem: doc.tokem || '',
          id_registro: doc.id_registro || '',
          bytes: doc.bytes,
          url: '/video/' + doc._id
        });
      }

      return res.json({
        ok: true,
        id_video: String(doc._id),
        tokem: doc.tokem || '',
        id_registro: doc.id_registro || '',
        bytes: doc.bytes,
        url: '/video/' + doc._id
      });
    } catch (error) {
      console.error('[video/save]', error);
      return res.status(500).json({ ok: false, error: 'Ocorreu um erro ao salvar o vídeo.' });
    }
  });

  app.get('/video/registro/:id_registro', async (req, res) => {
    try {
      const doc = await storeVideo.findOne({ id_registro: String(req.params.id_registro) })
        .sort({ createdAt: -1 })
        .select('_id tokem id_registro origem frames duracao_ms bytes createdAt');

      if (!doc) {
        return res.status(404).json({ ok: false, error: 'Vídeo não encontrado para este registro.' });
      }

      return res.json({
        ok: true,
        id_video: String(doc._id),
        tokem: doc.tokem || '',
        id_registro: doc.id_registro || '',
        origem: doc.origem,
        frames: doc.frames,
        duracao_ms: doc.duracao_ms,
        bytes: doc.bytes,
        createdAt: doc.createdAt,
        url: '/video/' + doc._id
      });
    } catch (error) {
      console.error('[video/registro]', error);
      return res.status(500).json({ ok: false, error: 'Ocorreu um erro ao consultar o vídeo.' });
    }
  });

  app.get('/video/:id', async (req, res) => {
    try {
      const doc = await storeVideo.findById(req.params.id);
      if (!doc || !doc.video || !doc.video.data) {
        return res.status(404).send('Vídeo não encontrado.');
      }

      const data = doc.video.data;
      res.setHeader('Content-Type', doc.video.contentType || CONTENT_AVI);
      res.setHeader('Content-Length', data.length);
      res.setHeader('Content-Disposition', 'inline; filename="seal-camera-' + doc._id + '.avi"');
      res.setHeader('Cache-Control', 'no-store');
      return res.send(data);
    } catch (error) {
      console.error('[video/:id]', error);
      return res.status(500).send('Ocorreu um erro no servidor.');
    }
  });
};
