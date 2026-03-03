const express = require('express');
const twilio = require('twilio');
const admin = require('firebase-admin');
require('dotenv').config();

const app = express();
app.use(express.urlencoded({ extended: false }));
app.use(express.json());

// Inicializar Firebase
admin.initializeApp({
  projectId: process.env.FIREBASE_PROJECT_ID,
  credential: admin.credential.cert({
    projectId: process.env.FIREBASE_PROJECT_ID,
    privateKey: process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n'),
    clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
  })
});

const db = admin.firestore();

// Inicializar Twilio
const twilioClient = twilio(
  process.env.TWILIO_ACCOUNT_SID,
  process.env.TWILIO_AUTH_TOKEN
);

const TWILIO_WHATSAPP = process.env.TWILIO_WHATSAPP_NUMBER;

// Armazenar estado das conversas (em produção, use banco de dados)
const conversas = {};

// Webhook para receber mensagens do WhatsApp
app.post('/webhook/whatsapp', async (req, res) => {
  try {
    const mensagem = req.body.Body; // Mensagem recebida
    const telefone = req.body.From; // Número de quem enviou
    const senderName = req.body.ProfileName || 'Cliente'; // Nome do contato

    console.log(`Mensagem de ${senderName} (${telefone}): ${mensagem}`);

    // Obter ou criar conversa
    if (!conversas[telefone]) {
      conversas[telefone] = {
        estado: 'inicial',
        usuarioId: null,
        clienteNome: senderName,
      };
    }

    const conversa = conversas[telefone];
    let resposta = '';

    // ==========================================
    // FLUXO 1: Identificar qual usuário
    // ==========================================
    if (conversa.estado === 'inicial') {
      // Aqui você pode pedir ao cliente qual usuário ele quer marcar compromisso
      resposta = `Olá ${senderName}! 👋\n\nBem-vindo ao Assistente Virtual!\n\n` +
                `Digite o nome do usuário que deseja marcar compromisso (ex: João):`;
      
      conversa.estado = 'aguardando_usuario';
    }

    // ==========================================
    // FLUXO 2: Procurar usuário no Firebase
    // ==========================================
    else if (conversa.estado === 'aguardando_usuario') {
      const nomeUsuario = mensagem.toLowerCase().trim();
      
      // Buscar usuário no Firebase
      const usuariosSnapshot = await db.collection('users')
        .where('nome', '==', nomeUsuario)
        .limit(1)
        .get();

      if (usuariosSnapshot.empty) {
        resposta = `Desculpe, não encontrei um usuário com o nome "${nomeUsuario}".\n\n` +
                  `Tente novamente com o nome correto:`;
      } else {
        const usuario = usuariosSnapshot.docs[0];
        conversa.usuarioId = usuario.id;
        
        resposta = `Ótimo! Encontrei ${usuario.data().nome}! 🎉\n\n` +
                  `Deseja marcar um compromisso com ele/a?\n\n` +
                  `1️⃣ Sim, quero marcar um compromisso\n` +
                  `2️⃣ Não, quero conversar diretamente`;
        
        conversa.estado = 'aguardando_opcao';
      }
    }

    // ==========================================
    // FLUXO 3: Opção do cliente
    // ==========================================
    else if (conversa.estado === 'aguardando_opcao') {
      if (mensagem === '1') {
        resposta = `Perfeito! 📅\n\n` +
                  `Qual dia você gostaria de marcar? (formato: DD/MM/YYYY)\n` +
                  `Exemplo: 25/02/2026`;
        
        conversa.estado = 'aguardando_data';
      } else if (mensagem === '2') {
        resposta = `Entendido! Você será conectado em breve com ${conversa.usuarioId}.\n\n` +
                  `Aguarde...`;
        
        // Notificar usuário que tem uma mensagem esperando
        await notificarUsuarioMensagemEsperando(conversa.usuarioId, senderName);
        
        conversa.estado = 'conversa_direta';
      } else {
        resposta = `Opção inválida. Digite 1 ou 2:`;
      }
    }

    // ==========================================
    // FLUXO 4: Coletar data
    // ==========================================
    else if (conversa.estado === 'aguardando_data') {
      const regex = /(\d{2})\/(\d{2})\/(\d{4})/;
      
      if (!regex.test(mensagem)) {
        resposta = `Data inválida. Use o formato DD/MM/YYYY:\n` +
                  `Exemplo: 25/02/2026`;
      } else {
        conversa.data = mensagem;
        
        resposta = `Ótimo! Dia ${mensagem} anotado. 📅\n\n` +
                  `Qual hora você prefere? (formato: HH:MM)\n` +
                  `Exemplo: 14:30`;
        
        conversa.estado = 'aguardando_hora';
      }
    }

    // ==========================================
    // FLUXO 5: Coletar hora
    // ==========================================
    else if (conversa.estado === 'aguardando_hora') {
      const regex = /(\d{2}):(\d{2})/;
      
      if (!regex.test(mensagem)) {
        resposta = `Hora inválida. Use o formato HH:MM:\n` +
                  `Exemplo: 14:30`;
      } else {
        conversa.hora = mensagem;
        
        resposta = `Perfeito! 🎯\n\n` +
                  `Qual é o motivo/assunto do compromisso?`;
        
        conversa.estado = 'aguardando_motivo';
      }
    }

    // ==========================================
    // FLUXO 6: Coletar motivo
    // ==========================================
    else if (conversa.estado === 'aguardando_motivo') {
      conversa.motivo = mensagem;
      
      // Criar pedido de compromisso
      const pedido = await criarPedidoCompromisso(conversa);
      
      resposta = `Perfeito! ✅\n\n` +
                `Seu pedido foi enviado para análise!\n\n` +
                `📅 Data: ${conversa.data}\n` +
                `⏰ Hora: ${conversa.hora}\n` +
                `📝 Assunto: ${conversa.motivo}\n\n` +
                `Em breve você receberá a confirmação. Obrigado! 🙏`;
      
      // Limpar conversa
      delete conversas[telefone];
      conversa.estado = 'finalizado';
    }

    // Enviar resposta
    await enviarMensagem(telefone, resposta);

    res.status(200).send('OK');
  } catch (error) {
    console.error('Erro:', error);
    res.status(500).send('Erro ao processar mensagem');
  }
});

// Função para enviar mensagem
async function enviarMensagem(numeroDestino, mensagem) {
  try {
    await twilioClient.messages.create({
      from: TWILIO_WHATSAPP,
      to: numeroDestino,
      body: mensagem
    });
    console.log('✅ Mensagem enviada');
  } catch (error) {
    console.error('❌ Erro ao enviar:', error);
  }
}

// Função para criar pedido de compromisso
async function criarPedidoCompromisso(conversa) {
  try {
    const docRef = await db.collection('users')
      .doc(conversa.usuarioId)
      .collection('pedidosCompromisso')
      .add({
        telefoneCliente: conversa.numeroTelefone,
        nomeCliente: conversa.clienteNome,
        data: conversa.data,
        hora: conversa.hora,
        motivo: conversa.motivo,
        status: 'pendente', // pendente, aprovado, rejeitado
        criadoEm: new Date().toISOString(),
        whatsapp: true
      });

    console.log('✅ Pedido criado:', docRef.id);
    return docRef.id;
  } catch (error) {
    console.error('❌ Erro ao criar pedido:', error);
    return null;
  }
}

// Função para notificar usuário
async function notificarUsuarioMensagemEsperando(usuarioId, nomeCliente) {
  try {
    // Você pode enviar uma notificação push aqui
    console.log(`📢 ${nomeCliente} quer conversar com você!`);
  } catch (error) {
    console.error('Erro:', error);
  }
}

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`🤖 Bot rodando em http://localhost:${PORT}`);
});
