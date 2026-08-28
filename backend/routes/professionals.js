const express = require('express');
const pool = require('../db/pool');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();
router.use(requireAuth);

router.get('/', async (req, res) => {
    const [rows] = await pool.query(
        'SELECT id, request_type AS type, request_date AS date FROM professional_requests WHERE user_id = ? ORDER BY request_date DESC',
        [req.user.id]
    );
    res.json(rows);
});

router.post('/', async (req, res) => {
    const { type } = req.body;
    if (!type) return res.status(400).json({ error: 'type is required.' });
    const [result] = await pool.query(
        'INSERT INTO professional_requests (user_id, request_type, request_date) VALUES (?, ?, NOW())',
        [req.user.id, type]
    );
    res.status(201).json({ id: result.insertId });
});

module.exports = router;
