const express = require('express');
const pool = require('../db/pool');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();
router.use(requireAuth);

router.get('/', async (req, res) => {
    const [rows] = await pool.query(
        'SELECT score, self_harm_level AS selfHarmLevel, date_taken AS dateTaken FROM baselines WHERE user_id = ? ORDER BY date_taken DESC LIMIT 1',
        [req.user.id]
    );
    res.json(rows[0] || null);
});

router.post('/', async (req, res) => {
    const { score, selfHarmLevel } = req.body;
    if (score === undefined) return res.status(400).json({ error: 'score is required.' });
    await pool.query(
        'INSERT INTO baselines (user_id, score, self_harm_level, date_taken) VALUES (?, ?, ?, NOW())',
        [req.user.id, score, selfHarmLevel || 0]
    );
    res.status(201).json({ ok: true });
});

module.exports = router;
