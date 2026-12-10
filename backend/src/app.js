const express = require('express');
const cors = require('cors');
const routes = require('./routes');
const errorMiddleware = require('./middlewares/error.middleware');

const app = express();

app.use(cors());
app.use(express.json());

app.use('/api', routes);

app.get('/', (req, res) => {
  res.json({ status: 'ok', message: 'API Seats backend opérationnelle' });
});

// Vérification Google Search Console (propriété https://seats-backend-bfh3.onrender.com)
app.get('/googled6d7706f71c3ddf7.html', (req, res) => {
  res.type('text/html').send('google-site-verification: googled6d7706f71c3ddf7.html');
});

app.use(errorMiddleware);

module.exports = app;