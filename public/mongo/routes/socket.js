module.exports = (app) => {

  function listarClientes(io) {
    const lista = [];
    io.sockets.sockets.forEach((socket) => {
      lista.push({
        id: socket.id,
        client: (socket.data && socket.data.client) || null
      });
    });
    return lista;
  }

  function encontrarSockets(io, client) {
    const alvo = String(client || '').trim();
    const encontrados = [];
    io.sockets.sockets.forEach((socket) => {
      const nome = socket.data.client || socket.data.sealCameraTokem || '';
      if (socket.id === alvo || nome === alvo) {
        encontrados.push(socket);
      }
    });
    return encontrados;
  }

  app.get('/socket/clientes', (req, res) => {
    const io = req.app.get('io');
    if (!io) {
      return res.status(500).json({ ok: false, error: 'Serviço de socket indisponível.' });
    }
    const clientes = listarClientes(io);
    return res.json({ ok: true, total: clientes.length, clientes: clientes });
  });

  function enviarMensagem(req, res) {
    const src = Object.assign({}, req.query || {}, req.body || {});
    const client = String(src.client || src.cliente || '').trim();
    const mensagem = src.mensagem != null ? src.mensagem : src.message;

    if (!client) {
      return res.status(400).json({
        ok: false,
        error: 'Informe o client (nome informado na conexão ou socket.id).'
      });
    }

    if (mensagem == null || String(mensagem).trim() === '') {
      return res.status(400).json({
        ok: false,
        error: 'Informe a mensagem.'
      });
    }

    const io = req.app.get('io');
    if (!io) {
      return res.status(500).json({
        ok: false,
        error: 'Serviço de socket indisponível.'
      });
    }

    const destinos = encontrarSockets(io, client);
    if (!destinos.length) {
      return res.status(404).json({
        ok: false,
        error: 'Client não conectado.',
        client: client,
        clientes: listarClientes(io)
      });
    }

    const payload = {
      client: client,
      mensagem: mensagem,
      data_hora: new Date().toISOString()
    };

    destinos.forEach((socket) => {

        if (socket.data.sealCameraTokem) {
      
          io.to(socket.id).emit('camera_gravar', {
            tokem: socket.data.sealCameraTokem,
            segundos: Number(mensagem),
            id_registro: String(src.id_registro || '')
          });
      
        } else {
      
          io.to(socket.id).emit('mensagem', payload);
      
        }
      
      });

    return res.json({
      ok: true,
      client: client,
      enviados: destinos.map((s) => ({ id: s.id, client: (s.data && s.data.client) || null })),
      payload: payload
    });
  }

  app.get('/socket/camera/gravar', (req, res) => {

    const io = req.app.get('io');

    const tokem = String(req.query.tokem || '')
        .replace(/[:-]/g, '')
        .toUpperCase();

    const segundos = Number(req.query.segundos);

    if (!io || !/^[0-9A-F]{12}$/.test(tokem) ||
        !Number.isInteger(segundos) ||
        segundos < 1 || segundos > 15) {

        return res.status(400).json({
            ok: false,
            erro: 'Parâmetros inválidos'
        });
    }

    const dados = {
        tokem,
        segundos,
        id_registro: String(req.query.id_registro || '')
    };

    io.emit('camera_gravar', dados);

    res.json({
        ok: true,
        dados
    });
});


  app.get('/socket/enviar', enviarMensagem);
  app.post('/socket/enviar', enviarMensagem);
};
