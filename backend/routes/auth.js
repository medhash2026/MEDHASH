const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const pool = require('../db/pool');

const router = express.Router();

function signToken(user) {
    return jwt.sign({ id: user.id, role: user.role }, process.env.JWT_SECRET, { expiresIn: '30d' });
}

router.post('/signup', async (req, res) => {
    try {
        const { name, email, password, role } = req.body;
        if (!email || !password || !role) return res.status(400).json({ error: 'name, email, password and role are required.' });
        if (!['victim', 'counselor'].includes(role)) return res.status(400).json({ error: 'role must be "victim" or "counselor".' });

        const cleanEmail = email.trim().toLowerCase();
        const [existing] = await pool.query('SELECT id FROM users WHERE email = ?', [cleanEmail]);
        if (existing.length) return res.status(409).json({ error: 'An account with that email already exists.' });

        const passwordHash = await bcrypt.hash(password, 10);
        const [result] = await pool.query(
            'INSERT INTO users (name, email, password_hash, role) VALUES (?, ?, ?, ?)',
            [name || 'Anonymous', cleanEmail, passwordHash, role]
        );

        if (role === 'victim') {
            await pool.query('INSERT INTO user_settings (user_id, auto_alert) VALUES (?, TRUE)', [result.insertId]);
        }

        const user = { id: result.insertId, name: name || 'Anonymous', email: cleanEmail, role };
        res.status(201).json({ token: signToken(user), user });
    } catch (err) {
        console.error('Signup error:', err);
        res.status(500).json({ error: 'Server error during signup.' });
    }
});

router.post('/signin', async (req, res) => {
    try {
        const { email, password, role } = req.body;
        if (!email || !password) return res.status(400).json({ error: 'email and password are required.' });

        const cleanEmail = email.trim().toLowerCase();
        const [rows] = await pool.query('SELECT * FROM users WHERE email = ?', [cleanEmail]);
        if (!rows.length) return res.status(404).json({ error: 'No account found with that email.' });

        const dbUser = rows[0];
        if (role && dbUser.role !== role) return res.status(400).json({ error: `This account is registered as a ${dbUser.role}.` });

        const match = await bcrypt.compare(password, dbUser.password_hash);
        if (!match) return res.status(401).json({ error: 'Incorrect password.' });

        const user = { id: dbUser.id, name: dbUser.name, email: dbUser.email, role: dbUser.role };
        res.json({ token: signToken(user), user });
    } catch (err) {
        console.error('Signin error:', err);
        res.status(500).json({ error: 'Server error during signin.' });
    }
});

router.post('/forgot-password/verify', async (req, res) => {
    // Frontend generates and emails the 4-digit code itself (via EmailJS); this endpoint
    // just looks up the account so the client knows who to reset once the code is verified.
    try {
        const { email } = req.body;
        const cleanEmail = (email || '').trim().toLowerCase();
        const [rows] = await pool.query('SELECT id, name, email, role FROM users WHERE email = ?', [cleanEmail]);
        if (!rows.length) return res.status(404).json({ error: 'No account found with that email.' });
        res.json({ user: rows[0] });
    } catch (err) {
        console.error('Forgot-password lookup error:', err);
        res.status(500).json({ error: 'Server error.' });
    }
});

router.post('/reset-password', async (req, res) => {
    try {
        const { email, newPassword } = req.body;
        if (!email || !newPassword || newPassword.length < 4) return res.status(400).json({ error: 'A valid email and a password of at least 4 characters are required.' });

        const cleanEmail = email.trim().toLowerCase();
        const [rows] = await pool.query('SELECT id FROM users WHERE email = ?', [cleanEmail]);
        if (!rows.length) return res.status(404).json({ error: 'No account found with that email.' });

        const passwordHash = await bcrypt.hash(newPassword, 10);
        await pool.query('UPDATE users SET password_hash = ? WHERE id = ?', [passwordHash, rows[0].id]);
        res.json({ ok: true });
    } catch (err) {
        console.error('Reset-password error:', err);
        res.status(500).json({ error: 'Server error.' });
    }
});

module.exports = router;
