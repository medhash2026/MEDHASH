const express = require('express');
const pool = require('../db/pool');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();
router.use(requireAuth);

router.get('/', async (req, res) => {
    const [rows] = await pool.query(
        'SELECT id, title, content, entry_date AS date, updated_at AS updatedAt FROM diary_entries WHERE user_id = ? ORDER BY entry_date DESC',
        [req.user.id]
    );
    res.json(rows);
});

router.post('/', async (req, res) => {
    const { title, content } = req.body;
    if (!content) return res.status(400).json({ error: 'content is required.' });
    const [result] = await pool.query(
        'INSERT INTO diary_entries (user_id, title, content, entry_date) VALUES (?, ?, ?, NOW())',
        [req.user.id, title || null, content]
    );
    res.status(201).json({ id: result.insertId });
});

router.put('/:id', async (req, res) => {
    const { title, content } = req.body;
    if (!content) return res.status(400).json({ error: 'content is required.' });
    const [result] = await pool.query(
        'UPDATE diary_entries SET title = ?, content = ?, updated_at = NOW() WHERE id = ? AND user_id = ?',
        [title || null, content, req.params.id, req.user.id]
    );
    if (!result.affectedRows) return res.status(404).json({ error: 'Entry not found.' });
    res.json({ ok: true });
});

router.delete('/:id', async (req, res) => {
    const [result] = await pool.query('DELETE FROM diary_entries WHERE id = ? AND user_id = ?', [req.params.id, req.user.id]);
    if (!result.affectedRows) return res.status(404).json({ error: 'Entry not found.' });
    res.json({ ok: true });
});

module.exports = router;
