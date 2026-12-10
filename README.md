# backend-evaluacion-2026

## Correo de verificación

`node app.js` y `npm start` cargan `backend/.env`. Para desarrollo local con la base local, usa `npm run dev`, que carga `backend/.env.development.local`. Railway usa las variables configuradas en su panel; no subas archivos `.env` al repositorio. El código de verificación se envía por SMTP con Nodemailer y una clave SMTP de Brevo.

En AWS, define estas variables en el entorno del proceso del backend y guarda `SMTP_PASS` en el gestor de secretos del servicio de despliegue. `SMTP_USER` debe ser el login SMTP que muestra Brevo y `SMTP_FROM` un remitente verificado. Inicia el backend con `npm start`.

```dotenv
SMTP_HOST=smtp-relay.brevo.com
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER=<login SMTP de Brevo>
SMTP_PASS=<clave SMTP de Brevo>
SMTP_FROM=cuenta-verificada@example.com
```
