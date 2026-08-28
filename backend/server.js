require('dotenv').config();
const express = require('express');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json({ limit: '5mb' })); // higher limit to allow base64 profile photos

app.get('/', (req, res) => res.json({ ok: true, service: 'MEDHASH API' }));

app.use('/api/auth', require('./routes/auth'));
app.use('/api/checkins', require('./routes/checkins'));
app.use('/api/diary', require('./routes/diary'));
app.use('/api/baseline', require('./routes/baseline'));
app.use('/api/relationships', require('./routes/relationships'));
app.use('/api/circle', require('./routes/circle'));
app.use('/api/sos', require('./routes/sos'));
app.use('/api/professionals', require('./routes/professionals'));
app.use('/api/profile', require('./routes/profile'));
app.use('/api/patients', require('./routes/patients'));

app.use((req, res) => res.status(404).json({ error: 'Not found.' }));

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
    console.error(err);
    res.status(500).json({ error: 'Unexpected server error.' });
});

const PORT = process.env.PORT || 4000;
app.listen(PORT, () => console.log(`MEDHASH API listening on http://localhost:${PORT}`));
