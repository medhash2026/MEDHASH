const express = require('express');
const pool = require('../db/pool');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();
router.use(requireAuth);

router.get('/', async (req, res) => {
    const [rows] = await pool.query(
        'SELECT id, log_date AS date, trigger_type AS `trigger`, contacts_notified AS contactsNotified, message FROM sos_log WHERE user_id = ? ORDER BY log_date DESC',
        [req.user.id]
    );
    res.json(rows);
});

router.post('/', async (req, res) => {
    const { trigger, contactsNotified, message } = req.body;
    const [result] = await pool.query(
        'INSERT INTO sos_log (user_id, log_date, trigger_type, contacts_notified, message) VALUES (?, NOW(), ?, ?, ?)',
        [req.user.id, trigger || 'Panic Button', JSON.stringify(contactsNotified || []), message || '']
    );
    res.status(201).json({ id: result.insertId });
});

router.get('/settings', async (req, res) => {
    const [rows] = await pool.query('SELECT auto_alert AS autoAlert FROM user_settings WHERE user_id = ?', [req.user.id]);
    res.json(rows[0] || { autoAlert: true });
});

router.put('/settings', async (req, res) => {
    const { autoAlert } = req.body;
    await pool.query(
        'INSERT INTO user_settings (user_id, auto_alert) VALUES (?, ?) ON DUPLICATE KEY UPDATE auto_alert = ?',
        [req.user.id, !!autoAlert, !!autoAlert]
    );
    res.json({ ok: true });
});

module.exports = router;
