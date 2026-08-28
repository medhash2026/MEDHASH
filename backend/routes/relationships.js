const express = require('express');
const pool = require('../db/pool');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();
router.use(requireAuth);

router.get('/', async (req, res) => {
    const [rows] = await pool.query('SELECT id, name, impact FROM relationships WHERE user_id = ?', [req.user.id]);
    res.json(rows);
});

router.post('/', async (req, res) => {
    const { name, impact } = req.body;
    if (!name) return res.status(400).json({ error: 'name is required.' });
    const [result] = await pool.query('INSERT INTO relationships (user_id, name, impact) VALUES (?, ?, ?)', [req.user.id, name, impact || 0]);
    res.status(201).json({ id: result.insertId });
});

router.delete('/:id', async (req, res) => {
    const [result] = await pool.query('DELETE FROM relationships WHERE id = ? AND user_id = ?', [req.params.id, req.user.id]);
    if (!result.affectedRows) return res.status(404).json({ error: 'Not found.' });
    res.json({ ok: true });
});

module.exports = router;
