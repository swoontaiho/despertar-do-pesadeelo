'use strict';
// Gera o par de chaves das notificações push (rode uma vez e guarde nas variáveis do servidor).
const webpush = require('web-push');
const k = webpush.generateVAPIDKeys();
console.log('\nCole estas duas variáveis no seu servidor (Render, etc.):\n');
console.log('VAPID_PUBLIC_KEY=' + k.publicKey);
console.log('VAPID_PRIVATE_KEY=' + k.privateKey);
console.log('VAPID_SUBJECT=mailto:SEU-EMAIL@exemplo.com\n');
