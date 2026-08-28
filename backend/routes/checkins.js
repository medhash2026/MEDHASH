const express = require('express');
const pool = require('../db/pool');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();
router.use(requireAuth);

// GET /api/checkins - all check-ins for the logged-in user, oldest first
router.get('/', async (req, res) => {
    const [rows] = await pool.query(
        'SELECT id, entry_date AS date, mood, tags, note FROM checkins WHERE user_id = ? ORDER BY entry_date ASC',
        [req.user.id]
    );
    res.json(rows);
});

// POST /api/checkins - create or overwrite today's check-in
router.post('/', async (req, res) => {
    const { mood, tags, note } = req.body;
    if (mood === undefined) return res.status(400).json({ error: 'mood is required.' });

    const [existing] = await pool.query(
        'SELECT id FROM checkins WHERE user_id = ? AND DATE(entry_date) = CURDATE()',
        [req.user.id]
    );

    if (existing.length) {
        await pool.query(
            'UPDATE checkins SET mood = ?, tags = ?, note = ? WHERE id = ?',
            [mood, JSON.stringify(tags || []), note || '', existing[0].id]
        );
        return res.json({ id: existing[0].id, updated: true });
    }

    const [result] = await pool.query(
        'INSERT INTO checkins (user_id, entry_date, mood, tags, note) VALUES (?, NOW(), ?, ?, ?)',
        [req.user.id, mood, JSON.stringify(tags || []), note || '']
    );
    res.status(201).json({ id: result.insertId, updated: false });
});

module.exports = router;
