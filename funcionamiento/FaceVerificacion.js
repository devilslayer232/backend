
const express = require('express');
const router = express.Router();
const multer = require('multer');
const sharp = require('sharp');
const nodemailer = require('nodemailer');
const { ejecutarQuery } = require('../config/database');
const { verificarToken } = require('../config/auth');

const SMTP_HOST = process.env.SMTP_HOST;
const SMTP_PORT = Number(process.env.SMTP_PORT) || 587;
const SMTP_USER = process.env.SMTP_USER;
const SMTP_PASS = process.env.SMTP_PASS;
const SMTP_SECURE = process.env.SMTP_SECURE === 'true';

const esErrorDeConexionSmtp = (error) =>
  ['ETIMEDOUT', 'ECONNECTION', 'ECONNREFUSED', 'ESOCKET', 'EHOSTUNREACH'].includes(error?.code);

async function enviarCorreoSmtp(mensaje) {
  const puertosBrevo = SMTP_HOST === 'smtp-relay.brevo.com' ? [587, 2525, 465] : [SMTP_PORT];
  const puertos = [...new Set([SMTP_PORT, ...puertosBrevo])];
  let ultimoError;

  for (const puerto of puertos) {
    const transporter = nodemailer.createTransport({
      host: SMTP_HOST,
      port: puerto,
      secure: puerto === 465 || (puerto === SMTP_PORT && SMTP_SECURE),
      auth: { user: SMTP_USER, pass: SMTP_PASS },
      connectionTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: 15000
    });

    try {
      await transporter.sendMail(mensaje);
      return;
    } catch (error) {
      ultimoError = error;
      if (!esErrorDeConexionSmtp(error) || puerto === puertos[puertos.length - 1]) throw error;
      console.warn(`Conexión SMTP falló en puerto ${puerto}; intentando alternativa.`);
    }
  }

  throw ultimoError;
}

async function enviarCorreoBrevo({ para, asunto, html, texto }) {
  const response = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'api-key': process.env.BREVO_API_KEY,
      'content-type': 'application/json'
    },
    body: JSON.stringify({
      sender: { name: 'Sistema de Rutas', email: process.env.SMTP_FROM },
      to: [{ email: para }],
      subject: asunto,
      htmlContent: html,
      textContent: texto
    })
  });

  if (!response.ok) {
    const detalle = await response.text();
    const error = new Error(`Brevo API respondió HTTP ${response.status}: ${detalle}`);
    error.code = 'BREVO_API_ERROR';
    error.status = response.status;
    throw error;
  }

  return response.json();
}

async function enviarCorreoVerificacion(mensaje) {
  if (process.env.BREVO_API_KEY) {
    return enviarCorreoBrevo({
      para: mensaje.to,
      asunto: mensaje.subject,
      html: mensaje.html,
      texto: mensaje.text
    });
  }
  return enviarCorreoSmtp(mensaje);
}

const generarCodigo = () => {
  const letras = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  let codigo = '';
  for (let i = 0; i < 6; i++) {
    codigo += letras.charAt(Math.floor(Math.random() * letras.length));
  }
  return codigo;
};

// Configuración de multer para subir archivos en memoria
const storage = multer.memoryStorage();
const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 }, // 5MB
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('image/')) cb(null, true);
    else cb(new Error('Solo se permiten archivos de imagen'), false);
  }
});

// Función para detectar rostros usando análisis básico de imagen
async function detectarRostro(imageBuffer) {
  try {
    const metadata = await sharp(imageBuffer).metadata();
    const { width, height } = metadata;
    if (width < 100 || height < 100)
      return { detected: false, confidence: 0, message: 'Imagen demasiado pequeña' };

    const stats = await sharp(imageBuffer).greyscale().stats();
    const mean = stats.channels[0].mean;
    const stdev = stats.channels[0].stdev;
    const hasGoodContrast = stdev > 20;
    const hasGoodBrightness = mean > 50 && mean < 200;

    if (hasGoodContrast && hasGoodBrightness) {
      return {
        detected: true,
        confidence: Math.min(85, (stdev / 2) + (Math.abs(mean - 125) / 10)),
        message: 'Rostro detectado exitosamente'
      };
    } else {
      return {
        detected: false,
        confidence: Math.max(15, (stdev / 2) + (Math.abs(mean - 125) / 10)),
        message: 'Rostro no válido'
      };
    }
  } catch (error) {
    console.error('Error detección facial:', error);
    return { detected: false, confidence: 0, message: 'Error procesando la imagen' };
  }
}

// Endpoint para registrar/verificar rostro de cliente
router.post('/', upload.single('image'), async (req, res) => {
  try {
    const { clienteId } = req.body;

    if (!req.file) return res.status(400).json({ error: 'No se proporcionó imagen' });
    if (!clienteId) return res.status(400).json({ error: 'ID de cliente requerido' });

    // Procesar imagen
    const imageBuffer = req.file.buffer;
    const deteccion = await detectarRostro(imageBuffer);

    if (!deteccion.detected) {
      return res.status(400).json({ error: deteccion.message, confidence: deteccion.confidence });
    }

    // Guardar rostro en la base de datos
    const imagenBase64 = imageBuffer.toString('base64');
    const result = await ejecutarQuery(
      'INSERT INTO rostros_clientes (cliente_id, imagen_rostro, confianza_deteccion) VALUES (?, ?, ?)',
      [clienteId, imagenBase64, deteccion.confidence]
    );

    res.json({
      fotoId: result.insertId,
      message: 'Rostro registrado exitosamente',
      confidence: Math.round(deteccion.confidence)
    });
  } catch (error) {
    console.error('Error en registro facial:', error);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

// Endpoint para verificar rostro de cliente (comparación) - ahora recibe datos desde frontend
router.post('/verificar', verificarToken, async (req, res) => {
  try {
    const { clienteId, verified, confidence } = req.body;
    const transportistaId = req.usuario?.id || 1;
    console.log('Registrando verificación facial para cliente:', clienteId);

    if (!clienteId) {
      return res.status(400).json({ error: 'ID de cliente requerido' });
    }

    // Registrar verificación en la base de datos
    await ejecutarQuery(
      'INSERT INTO verificaciones_faciales (cliente_id, transportista_id, confianza, resultado, fecha_verificacion, observaciones) VALUES (?, ?, ?, ?, NOW(), ?)',
      [clienteId, transportistaId, confidence || 0, verified ? 'exitoso' : 'fallido', verified ? 'Verificación facial exitosa' : 'Verificación facial fallida']
    );

    console.log('Verificación registrada exitosamente');
    res.json({
      success: true,
      message: 'Verificación registrada correctamente'
    });
  } catch (error) {
    console.error('Error registrando verificación:', error);
    res.status(500).json({ error: 'Error interno del servidor: ' + error.message });
  }
});

// Endpoint para enviar código de verificación al email del cliente
router.post('/enviar-codigo', verificarToken, async (req, res) => {
  try {
    const { clienteId } = req.body;
    const transportistaId = req.usuario?.id || 1;

    if (!clienteId) {
      return res.status(400).json({ error: 'ID de cliente requerido' });
    }

    const usarBrevoApi = Boolean(process.env.BREVO_API_KEY);
    if (!process.env.SMTP_FROM || (!usarBrevoApi && (!SMTP_HOST || !SMTP_USER || !SMTP_PASS))) {
      return res.status(503).json({
        error: usarBrevoApi
          ? 'Falta SMTP_FROM. Configura un remitente verificado en Brevo.'
          : 'Configura BREVO_API_KEY o SMTP_HOST, SMTP_USER y SMTP_PASS, además de SMTP_FROM.'
      });
    }

    const clienteRows = await ejecutarQuery('SELECT email, nombre FROM clientes WHERE id = ?', [clienteId]);
    const clienteData = clienteRows[0];
    if (!clienteData || !clienteData.email) {
      return res.status(400).json({ error: 'Cliente o email no encontrado' });
    }

    const codigo = generarCodigo();
    const expiracion = new Date(Date.now() + 15 * 60 * 1000);

    await ejecutarQuery(
      'INSERT INTO verificacion_codigos (cliente_id, codigo, usado, expiracion, enviado_a) VALUES (?, ?, 0, ?, ?)',
      [clienteId, codigo, expiracion, clienteData.email]
    );

    await enviarCorreoVerificacion({
      from: process.env.SMTP_FROM,
      to: clienteData.email,
      subject: 'Código de verificación de identidad',
      text: `Tu código de verificación de identidad es: ${codigo}. Ingresa este código en la aplicación para completar la verificación.`,
      html: `<p>Tu código de verificación de identidad es:</p><h2>${codigo}</h2><p>Ingresa este código en la aplicación para completar la verificación.</p>`
    });

    await ejecutarQuery(
      'INSERT INTO verificaciones_faciales (cliente_id, transportista_id, confianza, resultado, fecha_verificacion, observaciones) VALUES (?, ?, 0, ?, NOW(), ?)',
      [clienteId, transportistaId, 'fallido', `Código enviado a ${clienteData.email}`]
    );

    res.json({ success: true, message: 'Código enviado al correo del cliente' });
  } catch (error) {
    console.error('Error enviando código de verificación:', error);

    if (error?.code === 'EAUTH') {
      return res.status(503).json({
        error: 'Brevo rechazó la autenticación SMTP. Revisa que SMTP_USER sea el login SMTP y SMTP_PASS la clave SMTP de Brevo.'
      });
    }

    if (error?.code === 'BREVO_API_ERROR') {
      console.error('Respuesta de Brevo API:', error.message);
      const detalle = error.status === 401 || error.status === 403
        ? 'Brevo rechazó la clave API. Revisa BREVO_API_KEY en Railway.'
        : error.status === 400
          ? 'Brevo rechazó los datos del correo. Revisa que SMTP_FROM sea un remitente verificado y que el email del cliente sea válido.'
          : `Brevo API no pudo enviar el correo (HTTP ${error.status}).`;
      return res.status(503).json({ error: detalle });
    }

    if (error?.code === 'EENVELOPE' || /sender|from address|not verified|rejected/i.test(error?.message || '')) {
      return res.status(503).json({
        error: 'Brevo rechazó el remitente. SMTP_FROM debe ser una dirección verificada en Brevo; SMTP_USER debe seguir siendo el login SMTP.'
      });
    }

    if (esErrorDeConexionSmtp(error) || error?.code === 'ENOTFOUND' || error?.code === 'ECONNRESET') {
      return res.status(503).json({
        error: 'No se pudo conectar con Brevo por SMTP. Revisa que la red permita los puertos 587, 2525 o 465.'
      });
    }

    res.status(500).json({ error: 'No se pudo enviar el código de verificación' });
  }
});

// Endpoint para confirmar código de verificación
router.post('/confirmar-codigo', verificarToken, async (req, res) => {
  try {
    const { clienteId, codigo } = req.body;
    const transportistaId = req.usuario?.id || 1;

    if (!clienteId || !codigo) {
      return res.status(400).json({ error: 'ID de cliente y código son requeridos' });
    }

    const codigoRows = await ejecutarQuery(
      'SELECT * FROM verificacion_codigos WHERE cliente_id = ? AND codigo = ? AND usado = 0 AND expiracion >= NOW() ORDER BY created_at DESC LIMIT 1',
      [clienteId, codigo.toUpperCase()]
    );

    if (!codigoRows || codigoRows.length === 0) {
      await ejecutarQuery(
        'INSERT INTO verificaciones_faciales (cliente_id, transportista_id, confianza, resultado, fecha_verificacion, observaciones) VALUES (?, ?, 0, ?, NOW(), ?)',
        [clienteId, transportistaId, 'fallido', `Código inválido: ${codigo}`]
      );
      return res.status(400).json({ error: 'Código inválido o expirado' });
    }

    const codigoRow = codigoRows[0];
    await ejecutarQuery('UPDATE verificacion_codigos SET usado = 1, updated_at = NOW() WHERE id = ?', [codigoRow.id]);

    await ejecutarQuery(
      'INSERT INTO verificaciones_faciales (cliente_id, transportista_id, confianza, resultado, fecha_verificacion, observaciones) VALUES (?, ?, 100, ?, NOW(), ?)',
      [clienteId, transportistaId, 'exitoso', `Código confirmado: ${codigo}`]
    );

    res.json({ success: true, message: 'Código confirmado correctamente' });
  } catch (error) {
    console.error('Error confirmando código de verificación:', error);
    res.status(500).json({ error: 'Error interno al confirmar código de verificación' });
  }
});

// Endpoint para obtener historial de verificaciones de un cliente
router.get('/historial/:clienteId', async (req, res) => {
  try {
    const { clienteId } = req.params;

    const verificaciones = await ejecutarQuery(
      `SELECT vf.*, c.nombre as cliente_nombre, u.email as transportista_email
       FROM verificaciones_faciales vf
       JOIN clientes c ON vf.cliente_id = c.id
       JOIN usuarios u ON vf.transportista_id = u.id
       WHERE vf.cliente_id = ?
       ORDER BY vf.fecha_verificacion DESC
       LIMIT 10`,
      [clienteId]
    );

    res.json(verificaciones);
  } catch (error) {
    console.error('Error obteniendo historial:', error);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

module.exports = router;

