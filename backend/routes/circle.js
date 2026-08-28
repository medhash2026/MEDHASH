const express = require('express');
const pool = require('../db/pool');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();
router.use(requireAuth);

router.get('/', async (req, res) => {
    const [rows] = await pool.query('SELECT id, name, contact FROM safe_circle WHERE user_id = ?', [req.user.id]);
    res.json(rows);
});

router.post('/', async (req, res) => {
    const { name, contact } = req.body;
    if (!name || !contact) return res.status(400).json({ error: 'name and contact are required.' });
    const [result] = await pool.query('INSERT INTO safe_circle (user_id, name, contact) VALUES (?, ?, ?)', [req.user.id, name, contact]);
    res.status(201).json({ id: result.insertId });
});

router.delete('/:id', async (req, res) => {
    const [result] = await pool.query('DELETE FROM safe_circle WHERE id = ? AND user_id = ?', [req.params.id, req.user.id]);
    if (!result.affectedRows) return res.status(404).json({ error: 'Not found.' });
    res.json({ ok: true });
});

module.exports = router;
