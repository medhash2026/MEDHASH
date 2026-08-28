/* =========================================================================
   MEDHASH — frontend for the Express + MySQL backend in /backend.
   Auth, check-ins, diary, Safe Circle, SOS, profile, and the counsellor's
   patient roster are all persisted server-side now — "AI" features remain
   transparent, rule-based client-side simulations (see Responsible AI).
   ========================================================================= */

/* ---------------------------------------------------------------------
   0. STATE
--------------------------------------------------------------------- */
const API_BASE = 'http://localhost:4000/api';
let authToken   = null;   // JWT returned by the backend
let currentUser = null;   // {id, name, email, role}
let userData    = null;   // in-memory cache assembled from backend responses
let lang        = localStorage.getItem('mednova_lang') || 'en';

let breatheTimer = null;
let breathePhase = 0;
let groundStepIdx = -1;
let adaptiveNode = 'start';

const TAGS = ['Work','Family','Relationship','Health','Money','Sleep','School','Loneliness','Achievement','Gratitude'];

/* ---------------------------------------------------------------------
   EMAIL NOTIFICATIONS (EmailJS)
   Fill these in from your EmailJS dashboard (emailjs.com) — the Public
   Key is safe to expose client-side; it is NOT your Gmail password.
--------------------------------------------------------------------- */
const EMAILJS_PUBLIC_KEY = 'ZILcuufR3A4TnRfKF';
const EMAILJS_SERVICE_ID = 'service_ikf51sn';
const EMAILJS_WELCOME_TEMPLATE_ID = 'template_10vtw5a';
const EMAILJS_SOS_TEMPLATE_ID = 'template_raqz8nq';
const EMAILJS_RESET_TEMPLATE_ID = 'YOUR_RESET_TEMPLATE_ID';
let emailjsReady = false;

function initEmailJS() {
    if (window.emailjs && EMAILJS_PUBLIC_KEY && !EMAILJS_PUBLIC_KEY.startsWith('YOUR_')) {
        emailjs.init({ publicKey: EMAILJS_PUBLIC_KEY });
        emailjsReady = true;
    } else {
        console.info('MEDHASH: EmailJS not configured yet — welcome/SOS emails will be skipped. Fill in the EMAILJS_* constants in script.js.');
    }
}

function sendWelcomeEmail(user) {
    if (!emailjsReady || !user.email) return;
    emailjs.send(EMAILJS_SERVICE_ID, EMAILJS_WELCOME_TEMPLATE_ID, {
        to_email: user.email,
        to_name: user.name,
        login_time: new Date().toLocaleString()
    }).catch(err => console.error('MEDHASH: welcome email failed:', err));
}

function sendSosEmails(circleContacts, patientName) {
    if (!emailjsReady) return;
    const emailContacts = (circleContacts || []).filter(c => /\S+@\S+\.\S+/.test(c.contact));
    emailContacts.forEach(c => {
        emailjs.send(EMAILJS_SERVICE_ID, EMAILJS_SOS_TEMPLATE_ID, {
            to_email: c.contact,
            to_name: c.name,
            patient_name: patientName,
            alert_time: new Date().toLocaleString()
        }).catch(err => console.error('MEDHASH: SOS email failed:', err));
    });
}

/* ---------------------------------------------------------------------
   1. API HELPER
--------------------------------------------------------------------- */
async function apiRequest(path, options = {}) {
    const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
    if (authToken) headers.Authorization = 'Bearer ' + authToken;
    let res;
    try {
        res = await fetch(API_BASE + path, { ...options, headers });
    } catch (err) {
        throw new Error('Could not reach the MEDHASH server — is the backend running (npm start in /backend)?');
    }
    let data = null;
    try { data = await res.json(); } catch (e) { /* empty body */ }
    if (!res.ok) throw new Error((data && data.error) || `Request failed (${res.status})`);
    return data;
}

function emptyUserData() {
    return { baseline: null, checkins: [], relationships: [], circle: [], sosLog: [], settings: { autoAlert: true }, profile: {}, professionalRequests: [], diary: [] };
}

async function loadVictimData() {
    const [checkins, diary, baseline, relationships, circle, sosLog, settings, professionalRequests, profile] = await Promise.all([
        apiRequest('/checkins'), apiRequest('/diary'), apiRequest('/baseline'),
        apiRequest('/relationships'), apiRequest('/circle'), apiRequest('/sos'),
        apiRequest('/sos/settings'), apiRequest('/professionals'), apiRequest('/profile')
    ]);
    return {
        baseline: baseline || null,
        checkins: (checkins || []).map(c => ({ ...c, tags: c.tags || [] })),
        relationships: relationships || [],
        circle: circle || [],
        sosLog: (sosLog || []).map(s => ({ ...s, contactsNotified: s.contactsNotified || [] })),
        settings: { autoAlert: !!(settings && settings.autoAlert) },
        professionalRequests: professionalRequests || [],
        profile: profile || {},
        diary: diary || []
    };
}

/* ---------------------------------------------------------------------
   2. AUTH
--------------------------------------------------------------------- */
function setSession(user) { currentUser = user; }
function clearSession() { currentUser = null; userData = null; }

function persistSession() {
    if (currentUser && authToken) localStorage.setItem('mednova_session', JSON.stringify({ token: authToken, user: currentUser }));
    else localStorage.removeItem('mednova_session');
}

async function restoreSession() {
    const raw = localStorage.getItem('mednova_session');
    if (!raw) return;
    try {
        const { token, user } = JSON.parse(raw);
        authToken = token;
        setSession(user);
        if (user.role === 'victim') userData = await loadVictimData();
    } catch (err) {
        console.error('MEDHASH: could not restore session:', err);
        localStorage.removeItem('mednova_session');
        authToken = null;
    }
}

async function handleSignup(e) {
    e.preventDefault();
    const msg = document.getElementById('signupMsg');
    const role = document.querySelector('input[name="role"]:checked').value;
    const name = document.getElementById('suName').value.trim();
    const email = document.getElementById('suEmail').value.trim().toLowerCase();
    const pass = document.getElementById('suPassword').value;
    const confirm = document.getElementById('suConfirm').value;

    if (pass !== confirm) { msg.textContent = 'Passwords do not match.'; msg.className = 'form-msg'; return; }

    try {
        const data = await apiRequest('/auth/signup', { method: 'POST', body: JSON.stringify({ name, email, password: pass, role }) });
        authToken = data.token;
        setSession(data.user);
        persistSession();
        sendWelcomeEmail(data.user);

        if (role === 'victim') {
            userData = emptyUserData();
            msg.textContent = ''; renderAuthNav();
            showPage('onboarding');
        } else {
            userData = null;
            msg.textContent = ''; renderAuthNav();
            showPage('counselor');
        }
    } catch (err) {
        msg.textContent = err.message; msg.className = 'form-msg';
    }
}

async function handleSignin(e) {
    e.preventDefault();
    const msg = document.getElementById('signinMsg');
    const role = document.querySelector('input[name="role"]:checked').value;
    const email = document.getElementById('siEmail').value.trim().toLowerCase();
    const pass = document.getElementById('siPassword').value;

    try {
        const data = await apiRequest('/auth/signin', { method: 'POST', body: JSON.stringify({ email, password: pass, role }) });
        authToken = data.token;
        setSession(data.user);
        persistSession();
        sendWelcomeEmail(data.user);

        if (data.user.role === 'victim') {
            userData = await loadVictimData();
            msg.textContent = ''; renderAuthNav();
            showPage(userData.baseline ? 'victim' : 'onboarding');
        } else {
            msg.textContent = ''; renderAuthNav();
            showPage('counselor');
        }
    } catch (err) {
        msg.textContent = err.message;
    }
}

function handleLogout() {
    clearSession();
    authToken = null;
    persistSession();
    renderAuthNav();
    showPage('home');
}

function renderAuthNav() {
    const area = document.getElementById('authNavArea');
    area.innerHTML = '';
    if (currentUser) {
        const chip = document.createElement('span');
        chip.className = 'user-chip';
        chip.textContent = `${currentUser.name} (${currentUser.role})`;
        const dashBtn = document.createElement('button');
        dashBtn.textContent = currentUser.role === 'victim' ? 'Dashboard' : 'Clients';
        dashBtn.onclick = () => showPage(currentUser.role === 'victim' ? 'victim' : 'counselor');
        const outBtn = document.createElement('button');
        outBtn.textContent = 'Log Out';
        outBtn.onclick = handleLogout;
        area.append(chip, dashBtn, outBtn);
    } else {
        const inBtn = document.createElement('button');
        inBtn.textContent = 'Sign In'; inBtn.onclick = () => showPage('auth');
        const upBtn = document.createElement('button');
        upBtn.textContent = 'Sign Up'; upBtn.onclick = () => { showPage('auth'); switchAuthTab('signup'); };
        area.append(inBtn, upBtn);
    }
}

/* ---------------------------------------------------------------------
   3. PAGE NAVIGATION + "KNOW BEFORE PROCEEDING" INTRO MODAL
--------------------------------------------------------------------- */
const introContent = {
    home: { title: 'Welcome to MEDHASH', text: "A supportive space with mood tracking, AI-style pattern tools, a Safe Circle, and a fast panic button. Nothing here replaces professional or emergency care — see Responsible AI for the full picture." },
    auth: { title: 'Before you sign in', text: 'Choose whether you’re joining as someone seeking support or as a Counsellor. Your account and entries are saved securely on the MEDHASH server — see Responsible AI for details on how your data is stored.' },
    onboarding: { title: 'Your Baseline', text: 'These short questions build a private baseline that MEDHASH later compares your check-ins against. There are no right answers — just answer honestly.' },
    victim: { title: 'Your Dashboard', text: 'Use the sidebar to explore daily check-ins, the AI Change Detector, simulators, your relationship graph, and safety tools like Safe Circle and the Panic Button.' },
    counselor: { title: 'Counsellor Copilot', text: 'Add your patients using the "Add New Patient" section, then select one to see their trend, AI-suggested talking points, and a draft session summary.' },
    responsible: { title: 'Please read this once', text: 'An honest look at what the AI here can and can’t do, how your data is protected, and where to find real help in a crisis.' }
};

function maybeShowIntro(key) {
    const content = introContent[key];
    if (!content) return;
    const seen = JSON.parse(localStorage.getItem('mednova_seen_intros') || '{}');
    if (seen[key]) return;
    document.getElementById('introTitle').textContent = content.title;
    document.getElementById('introText').textContent = content.text;
    document.getElementById('introBackdrop').classList.add('open');
    seen[key] = true;
    localStorage.setItem('mednova_seen_intros', JSON.stringify(seen));
}

function showPage(name) {
    if ((name === 'victim' || name === 'counselor') && !currentUser) name = 'auth';
    document.querySelectorAll('.page').forEach(p => p.classList.remove('active'));
    const el = document.getElementById('page-' + name);
    if (el) el.classList.add('active');
    window.scrollTo({ top: 0, behavior: 'smooth' });
    maybeShowIntro(name);
    if (name === 'victim') refreshVictimDashboard();
    if (name === 'counselor') renderCounselorDashboard();
}

function switchAuthTab(tab) {
    document.querySelectorAll('.tab-btn').forEach(b => b.classList.toggle('active', b.dataset.authtab === tab));
    document.getElementById('signinForm').classList.toggle('hidden', tab !== 'signin');
    document.getElementById('signupForm').classList.toggle('hidden', tab !== 'signup');
    document.getElementById('forgotPasswordFlow').classList.add('hidden');
}

/* ---------------------------------------------------------------------
   2B. FORGOT PASSWORD (email verification code)
--------------------------------------------------------------------- */
let fpUser = null, fpCode = null, fpCodeExpiry = 0, fpAttempts = 0;

function showForgotPassword() {
    document.getElementById('signinForm').classList.add('hidden');
    document.getElementById('signupForm').classList.add('hidden');
    document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
    document.getElementById('forgotPasswordFlow').classList.remove('hidden');
    resetForgotFlow();
}

function resetForgotFlow() {
    fpUser = null; fpCode = null; fpCodeExpiry = 0; fpAttempts = 0;
    document.getElementById('fpStep1').classList.remove('hidden');
    document.getElementById('fpStep2').classList.add('hidden');
    document.getElementById('fpStep3').classList.add('hidden');
    document.getElementById('fpEmail').value = '';
    document.getElementById('fpCode').value = '';
    document.getElementById('fpNewPassword').value = '';
    document.getElementById('fpConfirmPassword').value = '';
    document.getElementById('fpMsg1').textContent = '';
    document.getElementById('fpMsg2').textContent = '';
    document.getElementById('fpMsg3').textContent = '';
}

function backToSigninFromForgot() {
    document.getElementById('forgotPasswordFlow').classList.add('hidden');
    switchAuthTab('signin');
}

function generateResetCode() { return String(Math.floor(1000 + Math.random() * 9000)); }

async function sendResetCode() {
    const email = document.getElementById('fpEmail').value.trim().toLowerCase();
    const msg = document.getElementById('fpMsg1');
    if (!email) { msg.textContent = 'Please enter your email.'; msg.className = 'form-msg'; return; }

    let user;
    try {
        const data = await apiRequest('/auth/forgot-password/verify', { method: 'POST', body: JSON.stringify({ email }) });
        user = data.user;
    } catch (err) {
        msg.textContent = err.message; msg.className = 'form-msg'; return;
    }
    if (!emailjsReady) { msg.textContent = 'Email sending is not configured on this site yet.'; msg.className = 'form-msg'; return; }

    fpUser = user;
    fpCode = generateResetCode();
    fpCodeExpiry = Date.now() + 10 * 60 * 1000;
    fpAttempts = 0;
    msg.textContent = 'Sending…'; msg.className = 'form-msg';
    try {
        await emailjs.send(EMAILJS_SERVICE_ID, EMAILJS_RESET_TEMPLATE_ID, {
            to_email: user.email, to_name: user.name, reset_code: fpCode
        });
        msg.textContent = '';
        document.getElementById('fpStep1').classList.add('hidden');
        document.getElementById('fpStep2').classList.remove('hidden');
    } catch (err) {
        console.error('MEDHASH: reset code email failed:', err);
        msg.textContent = 'Could not send the code — please try again in a moment.'; msg.className = 'form-msg';
    }
}

async function resendResetCode() {
    if (!fpUser) return;
    const msg = document.getElementById('fpMsg2');
    fpCode = generateResetCode();
    fpCodeExpiry = Date.now() + 10 * 60 * 1000;
    fpAttempts = 0;
    msg.textContent = 'Sending…'; msg.className = 'form-msg';
    try {
        await emailjs.send(EMAILJS_SERVICE_ID, EMAILJS_RESET_TEMPLATE_ID, {
            to_email: fpUser.email, to_name: fpUser.name, reset_code: fpCode
        });
        msg.textContent = 'A new code has been sent.'; msg.className = 'form-msg ok';
    } catch (err) {
        console.error('MEDHASH: resend reset code failed:', err);
        msg.textContent = 'Could not resend the code — try again shortly.'; msg.className = 'form-msg';
    }
}

function verifyResetCode() {
    const entered = document.getElementById('fpCode').value.trim();
    const msg = document.getElementById('fpMsg2');
    if (Date.now() > fpCodeExpiry) { msg.textContent = 'This code has expired. Please request a new one.'; msg.className = 'form-msg'; return; }
    fpAttempts++;
    if (fpAttempts > 5) { msg.textContent = 'Too many incorrect attempts. Please request a new code.'; msg.className = 'form-msg'; return; }
    if (entered !== fpCode) { msg.textContent = 'Incorrect code — please try again.'; msg.className = 'form-msg'; return; }

    msg.textContent = '';
    document.getElementById('fpStep2').classList.add('hidden');
    document.getElementById('fpStep3').classList.remove('hidden');
}

async function submitNewPassword() {
    const pass = document.getElementById('fpNewPassword').value;
    const confirm = document.getElementById('fpConfirmPassword').value;
    const msg = document.getElementById('fpMsg3');
    if (pass.length < 4) { msg.textContent = 'Password must be at least 4 characters.'; msg.className = 'form-msg'; return; }
    if (pass !== confirm) { msg.textContent = 'Passwords do not match.'; msg.className = 'form-msg'; return; }

    try {
        await apiRequest('/auth/reset-password', { method: 'POST', body: JSON.stringify({ email: fpUser.email, newPassword: pass }) });
        msg.textContent = 'Password reset! You can now sign in with your new password.'; msg.className = 'form-msg ok';
        const resetEmail = fpUser.email;
        setTimeout(() => {
            document.getElementById('forgotPasswordFlow').classList.add('hidden');
            switchAuthTab('signin');
            document.getElementById('siEmail').value = resetEmail;
        }, 1500);
    } catch (err) {
        msg.textContent = 'Could not reset password: ' + err.message; msg.className = 'form-msg';
    }
}

/* ---------------------------------------------------------------------
   4. HOME FEATURE GRID
--------------------------------------------------------------------- */
const FEATURES = [
    { icon: '🧭', title: 'Personal Mental Health Baseline', desc: 'A short private quiz builds your starting point for comparison.', action: 'start-victim' },
    { icon: '📈', title: 'AI Change Detector', desc: 'Flags meaningful shifts in mood versus your baseline and recent weeks.', tool: 'detector' },
    { icon: '🎛️', title: 'What-If Distress Simulator', desc: 'Explore how sleep, support and workload could shift predicted distress.', tool: 'whatif' },
    { icon: '🕸️', title: 'Emotional Relationship Graph', desc: 'Visualise which relationships lift you up and which weigh you down.', tool: 'graph' },
    { icon: '🔍', title: 'Pattern Discovery AI', desc: 'Surfaces recurring patterns across your check-in history.', tool: 'patterns' },
    { icon: '💬', title: 'Adaptive AI Question Generator', desc: 'A conversation that branches based on how you actually answer.', tool: 'adaptive' },
    { icon: '🛡️', title: 'Safe Circle', desc: 'Trusted people who can be alerted the moment you need them.', tool: 'circle' },
    { icon: '🩺', title: "Counsellor AI Copilot", desc: 'Gives counsellors AI-suggested talking points from client trends.', action: 'start-counselor' },
    { icon: '⚖️', title: 'Responsible AI', desc: 'Full transparency on how our simulated AI works and its limits.', page: 'responsible' },
    { icon: '🌍', title: 'Multi-Language', desc: 'Use MEDHASH in English, Hindi, or Spanish.', action: 'lang' },
    { icon: '🎙️', title: 'Voice-Based Emotion Analysis', desc: 'Speak, and MEDHASH estimates the emotion in your words — locally.', tool: 'voice' },
    { icon: '🔥', title: 'Calendar Streak', desc: 'Build a daily check-in habit and watch your streak grow.', tool: 'overview' },
    { icon: '🌿', title: 'AI Healing / Grounding Bot', desc: 'Guided breathing and 5-4-3-2-1 grounding, right when you need it.', action: 'open-assistant' },
    { icon: '🚨', title: 'One-Tap SOS', desc: 'Critical distress can trigger simulated alerts to your Safe Circle.', tool: 'sos' },
    { icon: '🔒', title: 'Secure Account Storage', desc: 'Your entries are saved to your account on the MEDHASH server, protected by a hashed password.', page: 'responsible' },
    { icon: '🧠', title: 'Quick Wellness Screening', desc: 'A fast 5-question mood screen, plus an optional camera demo with an honest disclaimer.', tool: 'wellness' },
    { icon: '🧑‍⚕️', title: 'Find a Professional', desc: 'Request a consultation with a psychologist, psychiatrist, or counsellor.', tool: 'professionals' },
    { icon: '📍', title: 'Nearby Hospitals', desc: 'Use your live location to find hospitals close to you in an emergency.', tool: 'hospitals' },
    { icon: '📅', title: 'Calendar & Profile', desc: 'Keep a personal profile and browse a full calendar, saved to your account.', tool: 'calendar' },
    { icon: '📔', title: 'Personal Diary', desc: 'A private journal to write freely, saved securely to your account.', tool: 'diary' },
    { icon: '📊', title: 'Weekly Report', desc: 'A 7-day snapshot of your mood, check-ins, and diary activity you can download.', tool: 'report' },
    { icon: '🎮', title: 'Mind Games', desc: 'Memory cards, a breathing bubble, a word puzzle, and a colour-focus game — playful ways to reset.', tool: 'games' }
];

function renderFeatureGrid() {
    const grid = document.getElementById('featureGrid');
    grid.innerHTML = FEATURES.map((f, i) => `
        <div class="feature-card" data-idx="${i}">
            <div class="fc-icon">${f.icon}</div>
            <h4>${f.title}</h4>
            <p>${f.desc}</p>
        </div>`).join('');
    grid.querySelectorAll('.feature-card').forEach(card => {
        card.addEventListener('click', () => {
            const f = FEATURES[+card.dataset.idx];
            if (f.action === 'start-victim') goRole('victim');
            else if (f.action === 'start-counselor') goRole('counselor');
            else if (f.action === 'open-assistant') { openPanel('assistantPanel'); switchFpTab('breathe'); }
            else if (f.action === 'lang') document.getElementById('langSelect').focus();
            else if (f.tool) {
                if (currentUser && currentUser.role === 'victim') { showPage('victim'); switchTool(f.tool); }
                else goRole('victim');
            } else if (f.page) showPage(f.page);
        });
    });
}

function goRole(role) {
    if (currentUser && currentUser.role === role) { showPage(role === 'victim' ? 'victim' : 'counselor'); return; }
    showPage('auth');
    document.querySelector(`input[name="role"][value="${role}"]`).checked = true;
}

/* ---------------------------------------------------------------------
   5. ONBOARDING BASELINE QUIZ
--------------------------------------------------------------------- */
const QUIZ = [
    { q: 'How would you rate your overall mood this past week?', opts: ['Good', 'Okay', 'Low', 'Very low'] },
    { q: 'How has your sleep been?', opts: ['Restful', 'Somewhat disrupted', 'Poor', 'Barely sleeping'] },
    { q: 'How is your energy and motivation?', opts: ['Strong', 'Fine', 'Low', 'Almost none'] },
    { q: 'How connected do you feel to people around you?', opts: ['Very connected', 'Somewhat', 'Distant', 'Very isolated'] },
    { q: 'How often do you feel anxious or on edge?', opts: ['Rarely', 'Sometimes', 'Often', 'Almost always'] },
    { q: 'How manageable does daily life feel right now?', opts: ['Very manageable', 'Mostly manageable', 'Difficult', 'Overwhelming'] },
    { q: 'How hopeful do you feel about the near future?', opts: ['Hopeful', 'Neutral', 'Uncertain', 'Hopeless'] },
    { q: 'Have you had thoughts of harming yourself recently?', opts: ['Never', 'Rarely', 'Sometimes', 'Often'], sensitive: true }
];
let quizIdx = 0;
let quizAnswers = [];

function startQuiz() {
    quizIdx = 0; quizAnswers = [];
    renderQuizStep();
}

function renderQuizStep() {
    const body = document.getElementById('quizBody');
    document.getElementById('quizProgress').style.width = Math.round((quizIdx / QUIZ.length) * 100) + '%';
    if (quizIdx >= QUIZ.length) { finishQuiz(); return; }
    const item = QUIZ[quizIdx];
    body.innerHTML = `
        <div class="quiz-question">
            <h4>${item.q}</h4>
            <div class="quiz-options">
                ${item.opts.map((o, i) => `<button class="quiz-opt" data-val="${i}">${o}</button>`).join('')}
            </div>
        </div>`;
    body.querySelectorAll('.quiz-opt').forEach(btn => {
        btn.onclick = () => {
            const val = +btn.dataset.val;
            quizAnswers[quizIdx] = val;
            if (item.sensitive && val >= 2) {
                body.insertAdjacentHTML('beforeend', `<div class="crisis-banner">${crisisMessage('It looks like things have felt very heavy. You deserve support right now — please consider reaching out to one of these resources, or add people to your Safe Circle so they can be there for you.')}</div>`);
                const cont = document.createElement('button');
                cont.className = 'btn btn-primary'; cont.style.marginTop = '1rem';
                cont.textContent = 'Continue';
                cont.onclick = () => { quizIdx++; renderQuizStep(); };
                body.appendChild(cont);
            } else {
                quizIdx++; renderQuizStep();
            }
        };
    });
}

async function finishQuiz() {
    const sum = quizAnswers.slice(0, 7).reduce((a, b) => a + b, 0); // 0-21, higher = more distress
    const wellbeing = Math.max(0, Math.min(10, 10 - Math.round((sum / 21) * 10)));
    const selfHarmLevel = quizAnswers[7] || 0;
    try {
        await apiRequest('/baseline', { method: 'POST', body: JSON.stringify({ score: wellbeing, selfHarmLevel }) });
        userData.baseline = { score: wellbeing, selfHarmLevel, dateTaken: new Date().toISOString() };
        document.getElementById('quizBody').innerHTML = `<div class="alert-box good">Baseline saved: <strong>${wellbeing}/10</strong>. Heading to your dashboard…</div>`;
        setTimeout(() => showPage('victim'), 900);
    } catch (err) {
        document.getElementById('quizBody').innerHTML = `<div class="alert-box warn">Could not save your baseline: ${err.message}</div>`;
    }
}

/* ---------------------------------------------------------------------
   6. CRISIS LANGUAGE / MESSAGE (shared safety helper)
--------------------------------------------------------------------- */
const CRISIS_WORDS = ['suicide', 'kill myself', 'end it all', 'end my life', 'hurt myself', 'self harm', 'self-harm', 'want to die', "don't want to live", 'no reason to live'];
function checkCrisisLanguage(text) {
    const low = text.toLowerCase();
    return CRISIS_WORDS.some(w => low.includes(w));
}
function crisisMessage(intro) {
    return `${intro ? `<p>${intro}</p>` : ''}
    <ul>
        <li>🇺🇸 US & Canada — 988 Suicide & Crisis Lifeline</li>
        <li>🇬🇧 UK & Ireland — Samaritans: 116 123</li>
        <li>🇮🇳 India — iCall: 9152987821</li>
        <li>Elsewhere — search your country's crisis helpline or contact local emergency services.</li>
    </ul>`;
}

/* ---------------------------------------------------------------------
   7. VICTIM DASHBOARD — TOOL SWITCHING
--------------------------------------------------------------------- */
function switchTool(name) {
    document.querySelectorAll('#victimSidebar .side-btn').forEach(b => b.classList.toggle('active', b.dataset.tool === name));
    document.querySelectorAll('.dash-content .tool-panel').forEach(p => p.classList.toggle('active', p.dataset.tool === name));
    if (name !== 'wellness') stopCameraTool();
    const renderers = {
        overview: renderOverview, checkin: renderCheckin, detector: renderDetector,
        whatif: renderWhatif, graph: renderGraph, patterns: renderPatterns, report: renderWeeklyReport,
        adaptive: () => { adaptiveNode = 'start'; renderAdaptive(); },
        voice: renderVoiceTab, circle: renderCircle, sos: renderSosLog,
        wellness: renderWellnessTool, professionals: renderProfessionalsTool, hospitals: renderHospitalsTool,
        calendar: renderCalendarTool, profile: renderProfileTool, diary: renderDiaryTool, games: renderGamesTool
    };
    if (renderers[name]) renderers[name]();
}

function refreshVictimDashboard() {
    if (!userData) return;
    renderOverview();
    updateCornerStreak();
}

/* ---- Overview ---- */
function dateKey(d) { return new Date(d).toDateString(); }

function computeStreak() {
    let streak = 0;
    const days = new Set(userData.checkins.map(c => dateKey(c.date)));
    let cursor = new Date();
    if (!days.has(cursor.toDateString())) cursor.setDate(cursor.getDate() - 1);
    while (days.has(cursor.toDateString())) { streak++; cursor.setDate(cursor.getDate() - 1); }
    return streak;
}

function renderOverview() {
    document.getElementById('streakCount').textContent = computeStreak();
    document.getElementById('baselineScore').textContent = userData.baseline ? userData.baseline.score + '/10' : '—';
    document.getElementById('entryCount').textContent = userData.checkins.length;
    renderOverviewReportMini();
    const cal = document.getElementById('calendarGrid');
    const days = new Set(userData.checkins.map(c => dateKey(c.date)));
    let html = '';
    for (let i = 34; i >= 0; i--) {
        const d = new Date(); d.setDate(d.getDate() - i);
        const filled = days.has(d.toDateString());
        const today = i === 0;
        html += `<div class="cal-cell ${filled ? 'filled' : ''} ${today ? 'today' : ''}" title="${d.toDateString()}"></div>`;
    }
    cal.innerHTML = html;
}

function updateCornerStreak() {
    if (userData) document.getElementById('cornerStreak').textContent = computeStreak();
}

/* ---- Check-in ---- */
function renderCheckin() {
    const todayEntry = userData.checkins.find(c => dateKey(c.date) === new Date().toDateString());
    const slider = document.getElementById('moodSlider');
    slider.value = todayEntry ? todayEntry.mood : 5;
    updateMoodReadout();
    const picker = document.getElementById('tagPicker');
    picker.innerHTML = TAGS.map(t => `<span class="tag-chip ${todayEntry && todayEntry.tags.includes(t) ? 'selected' : ''}" data-tag="${t}">${t}</span>`).join('');
    picker.querySelectorAll('.tag-chip').forEach(chip => chip.onclick = () => chip.classList.toggle('selected'));
    document.getElementById('ciNote').value = todayEntry ? todayEntry.note : '';
    document.getElementById('checkinMsg').textContent = '';
}

function updateMoodReadout() {
    const v = +document.getElementById('moodSlider').value;
    const emoji = v <= 2 ? '😢' : v <= 4 ? '🙁' : v <= 6 ? '😐' : v <= 8 ? '🙂' : '😄';
    document.getElementById('moodReadout').textContent = `${v} · ${emoji}`;
}

async function submitCheckin() {
    const mood = +document.getElementById('moodSlider').value;
    const tags = [...document.querySelectorAll('#tagPicker .tag-chip.selected')].map(c => c.dataset.tag);
    const note = document.getElementById('ciNote').value.trim();
    const msgEl = document.getElementById('checkinMsg');
    try {
        await apiRequest('/checkins', { method: 'POST', body: JSON.stringify({ mood, tags, note }) });
        const today = new Date().toISOString();
        const existingIdx = userData.checkins.findIndex(c => dateKey(c.date) === new Date().toDateString());
        const entry = { date: today, mood, tags, note };
        if (existingIdx >= 0) userData.checkins[existingIdx] = entry; else userData.checkins.push(entry);
        msgEl.textContent = 'Saved — thank you for checking in.';
        msgEl.className = 'form-msg ok';
        if (note && checkCrisisLanguage(note)) {
            msgEl.innerHTML += `<div class="crisis-banner">${crisisMessage('That note carries a lot of weight. Please consider reaching out now.')}</div>`;
        }
        refreshVictimDashboard();
    } catch (err) {
        msgEl.textContent = 'Could not save: ' + err.message; msgEl.className = 'form-msg';
    }
}

/* ---- My Diary ---- */
let editingDiaryId = null;

function renderDiaryTool() {
    editingDiaryId = null;
    document.getElementById('diaryTitle').value = '';
    document.getElementById('diaryContent').value = '';
    document.getElementById('diaryMsg').textContent = '';
    renderDiaryList();
}

function renderDiaryList() {
    const list = document.getElementById('diaryList');
    const entries = userData.diary.slice().sort((a, b) => new Date(b.date) - new Date(a.date));
    list.innerHTML = entries.map(e => `
        <div class="diary-entry" data-id="${e.id}">
            <h4>${e.title ? escapeHtml(e.title) : 'Untitled entry'}</h4>
            <div class="diary-date">${new Date(e.date).toLocaleString()}${e.updatedAt ? ' · edited' : ''}</div>
            <p>${escapeHtml(e.content)}</p>
            <div class="diary-actions">
                <button class="btn btn-secondary" data-edit="${e.id}">✏️ Edit</button>
                <button class="btn btn-danger" data-del="${e.id}">🗑️ Delete</button>
            </div>
        </div>`).join('') || '<p class="muted">No entries yet — write your first one above.</p>';
    list.querySelectorAll('[data-edit]').forEach(btn => btn.onclick = () => editDiaryEntry(btn.dataset.edit));
    list.querySelectorAll('[data-del]').forEach(btn => btn.onclick = () => deleteDiaryEntry(btn.dataset.del));
}

function escapeHtml(str) {
    return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function editDiaryEntry(id) {
    const entry = userData.diary.find(e => e.id == id);
    if (!entry) return;
    editingDiaryId = entry.id;
    document.getElementById('diaryTitle').value = entry.title || '';
    document.getElementById('diaryContent').value = entry.content;
    document.getElementById('diaryMsg').textContent = 'Editing entry — Save to update it, or New Entry to discard.';
    document.getElementById('diaryMsg').className = 'form-msg';
    document.getElementById('diaryContent').scrollIntoView({ behavior: 'smooth', block: 'center' });
}

async function deleteDiaryEntry(id) {
    try {
        await apiRequest('/diary/' + id, { method: 'DELETE' });
        userData.diary = userData.diary.filter(e => e.id != id);
        if (editingDiaryId == id) renderDiaryTool(); else renderDiaryList();
    } catch (err) {
        alert('Could not delete entry: ' + err.message);
    }
}

async function saveDiaryEntry() {
    const title = document.getElementById('diaryTitle').value.trim();
    const content = document.getElementById('diaryContent').value.trim();
    const msg = document.getElementById('diaryMsg');
    if (!content) { msg.textContent = 'Write something before saving.'; msg.className = 'form-msg'; return; }

    try {
        if (editingDiaryId) {
            await apiRequest('/diary/' + editingDiaryId, { method: 'PUT', body: JSON.stringify({ title, content }) });
            const entry = userData.diary.find(e => e.id == editingDiaryId);
            entry.title = title; entry.content = content; entry.updatedAt = new Date().toISOString();
        } else {
            const res = await apiRequest('/diary', { method: 'POST', body: JSON.stringify({ title, content }) });
            userData.diary.push({ id: res.id, title, content, date: new Date().toISOString() });
        }
        msg.textContent = 'Entry saved.';
        msg.className = 'form-msg ok';
        if (checkCrisisLanguage(content)) {
            msg.innerHTML += `<div class="crisis-banner">${crisisMessage('That entry carries a lot of weight. Please consider reaching out now.')}</div>`;
        }
        editingDiaryId = null;
        document.getElementById('diaryTitle').value = '';
        document.getElementById('diaryContent').value = '';
        renderDiaryList();
    } catch (err) {
        msg.textContent = 'Could not save: ' + err.message; msg.className = 'form-msg';
    }
}

/* ---- AI Change Detector ---- */
function drawTrend(canvas, checkins, baseline) {
    const ctx = canvas.getContext('2d');
    const w = canvas.width, h = canvas.height, pad = 30;
    ctx.clearRect(0, 0, w, h);
    ctx.strokeStyle = getComputedStyle(document.body).getPropertyValue('--border') || '#ccc';
    ctx.strokeRect(pad, 10, w - pad - 10, h - pad - 20);

    if (baseline != null) {
        const y = h - pad - 20 - (baseline / 10) * (h - pad - 30);
        ctx.strokeStyle = '#999'; ctx.setLineDash([6, 4]);
        ctx.beginPath(); ctx.moveTo(pad, y); ctx.lineTo(w - 10, y); ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = '#999'; ctx.font = '11px sans-serif';
        ctx.fillText('baseline', pad + 4, y - 4);
    }
    const recent = checkins.slice(-14);
    if (recent.length === 0) { ctx.fillStyle = '#999'; ctx.fillText('Log a few check-ins to see your trend.', pad, h / 2); return; }
    const stepX = (w - pad - 20) / Math.max(1, recent.length - 1);
    ctx.strokeStyle = '#5f9ea0'; ctx.lineWidth = 2; ctx.beginPath();
    recent.forEach((c, i) => {
        const x = pad + i * stepX;
        const y = h - pad - 20 - (c.mood / 10) * (h - pad - 30);
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
    ctx.stroke();
    recent.forEach((c, i) => {
        const x = pad + i * stepX;
        const y = h - pad - 20 - (c.mood / 10) * (h - pad - 30);
        const hue = (c.mood / 10) * 120;
        ctx.fillStyle = `hsl(${hue},70%,45%)`;
        ctx.beginPath(); ctx.arc(x, y, 5, 0, Math.PI * 2); ctx.fill();
    });
}

function avg(arr) { return arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null; }

function renderDetector() {
    const alertBox = document.getElementById('detectorAlert');
    const baseline = userData.baseline ? userData.baseline.score : null;
    const recent3 = avg(userData.checkins.slice(-3).map(c => c.mood));
    let html = '';
    if (baseline == null || recent3 == null) {
        alertBox.className = 'alert-box info';
        alertBox.innerHTML = 'Log a few check-ins after your baseline to activate the detector.';
    } else if (recent3 <= baseline - 2) {
        alertBox.className = 'alert-box warn';
        html = `Notable dip detected: your recent average mood (${recent3.toFixed(1)}) is meaningfully below your baseline (${baseline}). Consider reaching out to your Safe Circle or a counsellor.`;
    } else if (recent3 >= baseline + 2) {
        alertBox.className = 'alert-box good';
        html = `You're trending above your baseline (${recent3.toFixed(1)} vs ${baseline}) — nice work.`;
    } else {
        alertBox.className = 'alert-box info';
        html = `Your mood (${recent3.toFixed(1)}) looks stable relative to your baseline (${baseline}).`;
    }
    const weekAgo = userData.checkins.filter(c => {
        const days = (Date.now() - new Date(c.date).getTime()) / 86400000;
        return days >= 7 && days <= 14;
    });
    const prevAvg = avg(weekAgo.map(c => c.mood));
    if (prevAvg != null && recent3 != null) {
        html += `<br>Versus last week's average (${prevAvg.toFixed(1)}), you're ${recent3 > prevAvg ? 'up' : recent3 < prevAvg ? 'down' : 'unchanged'}.`;
    }
    if (html) alertBox.innerHTML = html;
    drawTrend(document.getElementById('trendCanvas'), userData.checkins, baseline);
}

/* ---- What-If Distress Simulator ---- */
const WHATIF_FACTORS = [
    { key: 'sleep', label: 'Sleep quality', weight: -0.4 },
    { key: 'support', label: 'Social support', weight: -0.35 },
    { key: 'workload', label: 'Workload / stress', weight: 0.4 },
    { key: 'exercise', label: 'Physical activity', weight: -0.25 },
    { key: 'isolation', label: 'Feelings of isolation', weight: 0.35 }
];
let whatifVals = { sleep: 5, support: 5, workload: 5, exercise: 5, isolation: 5 };

function renderWhatif() {
    const grid = document.getElementById('whatifSliders');
    grid.innerHTML = WHATIF_FACTORS.map(f => `
        <div>
            <label>${f.label} <span id="wv-${f.key}">${whatifVals[f.key]}</span></label>
            <input type="range" min="0" max="10" value="${whatifVals[f.key]}" id="ws-${f.key}">
        </div>`).join('');
    WHATIF_FACTORS.forEach(f => {
        document.getElementById(`ws-${f.key}`).addEventListener('input', e => {
            whatifVals[f.key] = +e.target.value;
            document.getElementById(`wv-${f.key}`).textContent = e.target.value;
            computeWhatif();
        });
    });
    computeWhatif();
}

function computeWhatif() {
    let score = 5;
    let worst = null, worstContribution = 0;
    WHATIF_FACTORS.forEach(f => {
        const contribution = f.weight * (whatifVals[f.key] - 5);
        score += contribution;
        if (contribution > worstContribution) { worstContribution = contribution; worst = f; }
    });
    score = Math.max(0, Math.min(10, score));
    document.getElementById('gaugeFill').style.width = (score / 10 * 100) + '%';
    document.getElementById('gaugeLabel').textContent = `${score.toFixed(1)} / 10`;
    const tips = document.getElementById('whatifTips');
    const list = [];
    if (whatifVals.sleep <= 3) list.push('Sleep is a big lever here — even small improvements in sleep tend to lower predicted distress.');
    if (whatifVals.support <= 3) list.push('Low social support is pulling the score up — consider adding someone to your Safe Circle.');
    if (whatifVals.workload >= 7) list.push('Workload is elevated — look for one task you can delay or delegate this week.');
    if (whatifVals.isolation >= 7) list.push('Isolation is a strong contributor — even a short message to a friend can help.');
    if (list.length === 0) list.push('Your current mix of factors looks fairly balanced.');
    tips.innerHTML = list.map(t => `<li>${t}</li>`).join('');
}

/* ---- Emotional Relationship Graph ---- */
function drawRelGraph(canvas, rels) {
    const ctx = canvas.getContext('2d');
    const w = canvas.width, h = canvas.height, cx = w / 2, cy = h / 2;
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = '#5f9ea0';
    ctx.beginPath(); ctx.arc(cx, cy, 34, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#fff'; ctx.font = 'bold 13px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText('You', cx, cy);
    const radius = Math.min(w, h) / 2 - 55;
    rels.forEach((r, i) => {
        const angle = (i / Math.max(1, rels.length)) * Math.PI * 2 - Math.PI / 2;
        const x = cx + radius * Math.cos(angle), y = cy + radius * Math.sin(angle);
        const hue = ((r.impact + 5) / 10) * 120;
        const color = `hsl(${hue},65%,45%)`;
        ctx.strokeStyle = color; ctx.lineWidth = 2;
        ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(x, y); ctx.stroke();
        ctx.fillStyle = color;
        ctx.beginPath(); ctx.arc(x, y, 24, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = '#fff'; ctx.font = 'bold 11px sans-serif';
        ctx.fillText((r.name || '?').slice(0, 3).toUpperCase(), x, y);
    });
    ctx.textAlign = 'start';
}

function renderGraph() {
    drawRelGraph(document.getElementById('relCanvas'), userData.relationships);
    const list = document.getElementById('relList');
    list.innerHTML = userData.relationships.map(r => `
        <li><span>${r.name} — impact ${r.impact > 0 ? '+' : ''}${r.impact}</span><button data-id="${r.id}">Remove</button></li>`).join('') || '<li class="muted">No one added yet.</li>';
    list.querySelectorAll('button[data-id]').forEach(btn => btn.onclick = async () => {
        try {
            await apiRequest('/relationships/' + btn.dataset.id, { method: 'DELETE' });
            userData.relationships = userData.relationships.filter(r => r.id != btn.dataset.id);
            renderGraph();
        } catch (err) { alert('Could not remove: ' + err.message); }
    });
}

async function addRelationship() {
    const name = document.getElementById('relName').value.trim();
    const impact = +document.getElementById('relImpact').value;
    if (!name) return;
    try {
        const res = await apiRequest('/relationships', { method: 'POST', body: JSON.stringify({ name, impact }) });
        userData.relationships.push({ id: res.id, name, impact });
        document.getElementById('relName').value = '';
        document.getElementById('relImpact').value = 0;
        renderGraph();
    } catch (err) { alert('Could not add: ' + err.message); }
}

/* ---- Pattern Discovery AI (shared with counselor copilot) ---- */
function generatePatternInsights(entries) {
    if (!entries || entries.length < 4) return ['Log at least 4 check-ins to unlock pattern discovery.'];
    const insights = [];
    const overall = avg(entries.map(e => e.mood));

    const byDay = {};
    entries.forEach(e => {
        const d = new Date(e.date).getDay();
        (byDay[d] = byDay[d] || []).push(e.mood);
    });
    const dayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    let lowestDay = null, lowestAvg = 11;
    Object.entries(byDay).forEach(([d, moods]) => {
        if (moods.length >= 2 && avg(moods) < lowestAvg) { lowestAvg = avg(moods); lowestDay = d; }
    });
    if (lowestDay != null) insights.push(`Your mood tends to dip on ${dayNames[lowestDay]}s (avg ${lowestAvg.toFixed(1)} vs overall ${overall.toFixed(1)}).`);

    const tagStats = {};
    entries.forEach(e => (e.tags || []).forEach(t => {
        tagStats[t] = tagStats[t] || [];
        tagStats[t].push(e.mood);
    }));
    Object.entries(tagStats).forEach(([tag, moods]) => {
        if (moods.length >= 2 && avg(moods) <= overall - 1.5) {
            insights.push(`Entries tagged "${tag}" average ${(overall - avg(moods)).toFixed(1)} points lower than your overall mood.`);
        }
    });

    const half = Math.floor(entries.length / 2);
    const firstHalf = avg(entries.slice(0, half).map(e => e.mood));
    const secondHalf = avg(entries.slice(half).map(e => e.mood));
    if (secondHalf - firstHalf <= -1) insights.push('Your mood has been trending downward across your logged history.');
    else if (secondHalf - firstHalf >= 1) insights.push('Your mood has been trending upward across your logged history — keep going.');

    if (insights.length === 0) insights.push('No strong patterns yet — keep checking in and this will sharpen over time.');
    return insights;
}

function renderPatterns() {
    const results = generatePatternInsights(userData.checkins);
    document.getElementById('patternResults').innerHTML = results.map(i => `<div class="insight-card">${i}</div>`).join('');
}

/* ---- Weekly Report ---- */
function daysAgo(n) {
    const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - n);
    return d;
}
function inRange(dateStr, start, end) {
    const t = new Date(dateStr).getTime();
    return t >= start.getTime() && t <= end.getTime();
}

function computeWeeklyStats() {
    const weekStart = daysAgo(6);
    const weekEnd = new Date(); weekEnd.setHours(23, 59, 59, 999);
    const prevStart = daysAgo(13);
    const prevEnd = daysAgo(7); prevEnd.setHours(23, 59, 59, 999);

    const weekCheckins = userData.checkins.filter(c => inRange(c.date, weekStart, weekEnd));
    const prevCheckins = userData.checkins.filter(c => inRange(c.date, prevStart, prevEnd));
    const weekDiary = userData.diary.filter(d => inRange(d.date, weekStart, weekEnd));

    const avgWeek = avg(weekCheckins.map(c => c.mood));
    const avgPrev = avg(prevCheckins.map(c => c.mood));
    const baseline = userData.baseline ? userData.baseline.score : null;

    const tagCounts = {};
    weekCheckins.forEach(c => (c.tags || []).forEach(t => tagCounts[t] = (tagCounts[t] || 0) + 1));
    const sortedTags = Object.entries(tagCounts).sort((a, b) => b[1] - a[1]);

    return { weekStart, weekEnd, weekCheckins, prevCheckins, weekDiary, avgWeek, avgPrev, baseline, sortedTags };
}

function renderOverviewReportMini() {
    const { weekCheckins, avgWeek, avgPrev, weekDiary } = computeWeeklyStats();
    const deltaText = avgWeek != null && avgPrev != null
        ? (avgWeek > avgPrev ? `▲ +${(avgWeek - avgPrev).toFixed(1)}` : avgWeek < avgPrev ? `▼ -${(avgPrev - avgWeek).toFixed(1)}` : '— no change')
        : '—';
    document.getElementById('overviewReportMini').innerHTML = `
        <div class="stat-card accent-mint"><span class="stat-num">${avgWeek != null ? avgWeek.toFixed(1) : '—'}</span><span class="stat-label">Avg Mood This Week</span></div>
        <div class="stat-card accent-sky"><span class="stat-num">${weekCheckins.length}/7</span><span class="stat-label">Days Checked In</span></div>
        <div class="stat-card accent-gold"><span class="stat-num">${weekDiary.length}</span><span class="stat-label">Diary Entries</span></div>
        <div class="stat-card accent-orchid"><span class="stat-num">${deltaText}</span><span class="stat-label">Vs Last Week</span></div>`;
}

function renderWeeklyReport() {
    const { weekStart, weekEnd, weekCheckins, avgWeek, avgPrev, baseline, weekDiary, sortedTags } = computeWeeklyStats();

    document.getElementById('reportRange').textContent =
        `${weekStart.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} – ${weekEnd.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}`;

    const deltaText = avgWeek != null && avgPrev != null
        ? (avgWeek > avgPrev ? `▲ +${(avgWeek - avgPrev).toFixed(1)}` : avgWeek < avgPrev ? `▼ -${(avgPrev - avgWeek).toFixed(1)}` : '— no change')
        : '—';

    document.getElementById('reportStats').innerHTML = `
        <div class="stat-card accent-mint"><span class="stat-num">${avgWeek != null ? avgWeek.toFixed(1) : '—'}</span><span class="stat-label">Avg Mood This Week</span></div>
        <div class="stat-card accent-sky"><span class="stat-num">${weekCheckins.length}/7</span><span class="stat-label">Days Checked In</span></div>
        <div class="stat-card accent-gold"><span class="stat-num">${weekDiary.length}</span><span class="stat-label">Diary Entries</span></div>
        <div class="stat-card accent-orchid"><span class="stat-num">${deltaText}</span><span class="stat-label">Vs Last Week</span></div>`;

    drawTrend(document.getElementById('reportCanvas'), weekCheckins, baseline);

    document.getElementById('reportTags').innerHTML = sortedTags.length
        ? sortedTags.map(([t, n]) => `<span class="tag-chip selected">${t} (${n})</span>`).join('')
        : '<span class="muted">No tags logged this week.</span>';

    const insights = [];
    insights.push(weekCheckins.length === 0
        ? "You haven't logged a check-in yet this week — the Daily Check-In tab takes under a minute."
        : `You checked in ${weekCheckins.length} of the last 7 days.`);
    if (avgWeek != null) insights.push(`Your average mood this week was ${avgWeek.toFixed(1)}/10.`);
    if (avgWeek != null && avgPrev != null) {
        insights.push(avgWeek > avgPrev ? `That's up ${(avgWeek - avgPrev).toFixed(1)} points from last week — good direction.`
            : avgWeek < avgPrev ? `That's down ${(avgPrev - avgWeek).toFixed(1)} points from last week. Consider a check-in with your Safe Circle or a counsellor.`
            : "That's steady compared to last week.");
    }
    if (avgWeek != null && baseline != null) {
        insights.push(avgWeek <= baseline - 2 ? `This week is running below your baseline (${baseline}/10) — the AI Change Detector has more detail.`
            : avgWeek >= baseline + 2 ? `This week is running above your baseline (${baseline}/10).`
            : `This week is close to your baseline (${baseline}/10).`);
    }
    if (sortedTags.length) insights.push(`Your most-logged theme this week was "${sortedTags[0][0]}" (${sortedTags[0][1]} time${sortedTags[0][1] > 1 ? 's' : ''}).`);
    insights.push(`You wrote ${weekDiary.length} diary ${weekDiary.length === 1 ? 'entry' : 'entries'} this week.`);
    document.getElementById('reportInsights').innerHTML = insights.map(i => `<div class="insight-card">${i}</div>`).join('');
}

function downloadWeeklyReport() {
    const weekEnd = new Date();
    const rangeText = document.getElementById('reportRange').textContent;
    const stats = [...document.getElementById('reportStats').querySelectorAll('.stat-card')]
        .map(c => `${c.querySelector('.stat-label').textContent}: ${c.querySelector('.stat-num').textContent}`).join('\n');
    const insights = [...document.getElementById('reportInsights').querySelectorAll('.insight-card')]
        .map(c => '- ' + c.textContent).join('\n');
    const text = `MEDHASH Weekly Report\n${rangeText}\n\n${stats}\n\nInsights:\n${insights}\n\nGenerated locally by MEDHASH — not a clinical assessment.`;
    const blob = new Blob([text], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `mednova-weekly-report-${weekEnd.toISOString().slice(0, 10)}.txt`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
}

/* ---- Adaptive AI Question Generator ---- */
const ADAPTIVE_TREE = {
    start: { text: "Hey, before you dive into your tools — how would you describe your mood right now?", options: [{ label: 'Pretty low 😞', next: 'lowSleep' }, { label: 'Okay, mixed 😐', next: 'mixedContext' }, { label: 'Good 🙂', next: 'goodWhat' }] },
    lowSleep: { text: "I'm sorry it's been low. How has your sleep been the past few nights?", options: [{ label: 'Barely sleeping', next: 'lowSupport' }, { label: 'Sleeping too much', next: 'lowSupport' }, { label: 'Sleep is fine', next: 'lowSupport' }] },
    lowSupport: { text: "Is there someone you feel you could talk to about how you're feeling?", options: [{ label: "Yes, haven't reached out", next: 'lowEnd' }, { label: 'Not really, I feel alone', next: 'lowAlone' }, { label: 'Yes, and I have', next: 'lowEnd' }] },
    lowAlone: { text: "That sounds really hard to carry alone. Your Safe Circle and a counsellor are here whenever you're ready — even one message can help. Want a grounding exercise right now?", options: [{ label: 'Yes please', next: 'toGrounding' }, { label: 'Maybe later', next: 'end' }] },
    toGrounding: { text: 'Great — open the Assistant panel in the bottom-left corner and pick the Grounding tab.', options: [{ label: 'Okay', next: 'end' }] },
    lowEnd: { text: 'Reaching out, even briefly, tends to help more than we expect beforehand. Consider sending an update through Safe Circle today.', options: [{ label: 'Okay', next: 'end' }] },
    mixedContext: { text: "Mixed days are valid too. What's weighing on you most?", options: [{ label: 'Work / studies', next: 'mixedTip' }, { label: 'Relationships', next: 'mixedTip' }, { label: 'Health', next: 'mixedTip' }, { label: 'Hard to say', next: 'mixedTip' }] },
    mixedTip: { text: 'Thanks for sharing. Naming it is a useful first step — try logging today’s check-in with that tag so Pattern Discovery can track it over time.', options: [{ label: 'Got it', next: 'end' }] },
    goodWhat: { text: "Love to hear it. What's one thing that's going well today?", options: [{ label: 'Good sleep', next: 'goodReinforce' }, { label: 'Support from someone', next: 'goodReinforce' }, { label: 'Just a good day', next: 'goodReinforce' }] },
    goodReinforce: { text: 'Noting what works is powerful — it becomes a pattern MEDHASH can help you repeat. Keep it up!', options: [{ label: 'Thanks!', next: 'end' }] },
    end: { text: "That's it for now — restart anytime, or head to Overview to log today's check-in.", options: [] }
};

function renderAdaptive() {
    const chat = document.getElementById('adaptiveChat');
    chat.innerHTML = '';
    appendBubble(chat, ADAPTIVE_TREE[adaptiveNode].text, 'ai');
    renderAdaptiveOptions();
}
function renderAdaptiveOptions() {
    const opts = document.getElementById('adaptiveOptions');
    const node = ADAPTIVE_TREE[adaptiveNode];
    opts.innerHTML = '';
    node.options.forEach(o => {
        const btn = document.createElement('button');
        btn.textContent = o.label;
        btn.onclick = () => {
            const chat = document.getElementById('adaptiveChat');
            appendBubble(chat, o.label, 'user');
            adaptiveNode = o.next;
            appendBubble(chat, ADAPTIVE_TREE[adaptiveNode].text, 'ai');
            renderAdaptiveOptions();
        };
        opts.appendChild(btn);
    });
}
function appendBubble(container, text, who) {
    const div = document.createElement('div');
    div.className = 'bubble ' + who;
    div.textContent = text;
    container.appendChild(div);
    container.scrollTop = container.scrollHeight;
}

/* ---- Voice-Based Emotion Analysis ---- */
const EMOTION_WORDS = {
    happy: ['happy', 'great', 'excited', 'good', 'joyful', 'glad', 'grateful', 'proud'],
    sad: ['sad', 'down', 'depressed', 'low', 'crying', 'hopeless', 'empty', 'lonely'],
    angry: ['angry', 'furious', 'annoyed', 'frustrated', 'mad', 'irritated'],
    anxious: ['anxious', 'nervous', 'worried', 'scared', 'panic', 'stressed', 'afraid'],
    calm: ['calm', 'relaxed', 'peaceful', 'fine', 'okay', 'content']
};
const EMOTION_EMOJI = { happy: '😄', sad: '😢', angry: '😠', anxious: '😰', calm: '😌' };

function classifyEmotion(text) {
    const low = text.toLowerCase();
    let best = null, bestCount = 0;
    Object.entries(EMOTION_WORDS).forEach(([emo, words]) => {
        const count = words.reduce((acc, w) => acc + (low.includes(w) ? 1 : 0), 0);
        if (count > bestCount) { bestCount = count; best = emo; }
    });
    return best;
}

function renderVoiceTab() {
    const status = document.getElementById('voiceStatus');
    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRec) { status.textContent = 'Voice recognition is not supported in this browser. Try Chrome on desktop.'; document.getElementById('voiceBtn').disabled = true; }
    else status.textContent = '';
    document.getElementById('voiceResult').innerHTML = '';
}

function startVoiceListening() {
    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRec) return;
    const rec = new SpeechRec();
    const voiceLocales = { hi: 'hi-IN', es: 'es-ES', te: 'te-IN', ta: 'ta-IN', kn: 'kn-IN', pa: 'pa-IN', bn: 'bn-IN', bho: 'hi-IN' };
    rec.lang = voiceLocales[lang] || 'en-US';
    rec.interimResults = false;
    const status = document.getElementById('voiceStatus');
    status.textContent = 'Listening…';
    rec.onresult = (e) => {
        const transcript = e.results[0][0].transcript;
        const emo = classifyEmotion(transcript);
        const box = document.getElementById('voiceResult');
        let html = `<p><strong>You said:</strong> "${transcript}"</p>`;
        if (emo) html += `<p><strong>Detected emotion:</strong> ${EMOTION_EMOJI[emo]} ${emo}</p>`;
        else html += `<p><strong>Detected emotion:</strong> neutral / mixed</p>`;
        if (checkCrisisLanguage(transcript)) html += `<div class="crisis-banner">${crisisMessage('That sounded serious. Please consider reaching out right now.')}</div>`;
        box.innerHTML = html;
        status.textContent = 'Done.';
    };
    rec.onerror = () => { status.textContent = 'Could not access microphone or recognize speech.'; };
    rec.onend = () => { if (status.textContent === 'Listening…') status.textContent = ''; };
    rec.start();
}

/* ---- Safe Circle ---- */
function renderCircle() {
    const list = document.getElementById('circleList');
    list.innerHTML = userData.circle.map(c => `<li><span>${c.name} — ${c.contact}</span><button data-id="${c.id}">Remove</button></li>`).join('') || '<li class="muted">No contacts yet.</li>';
    list.querySelectorAll('button[data-id]').forEach(btn => btn.onclick = async () => {
        try {
            await apiRequest('/circle/' + btn.dataset.id, { method: 'DELETE' });
            userData.circle = userData.circle.filter(c => c.id != btn.dataset.id);
            renderCircle(); renderQuickCircle();
        } catch (err) { alert('Could not remove: ' + err.message); }
    });
    renderQuickCircle();
}
function renderQuickCircle() {
    const q = document.getElementById('quickCircleList');
    if (!userData) { q.innerHTML = ''; return; }
    q.innerHTML = userData.circle.map(c => `<li><span>${c.name} — ${c.contact}</span></li>`).join('') || '<li class="muted">No contacts yet. Add some in Safe Circle.</li>';
}
async function addCircleContact() {
    const name = document.getElementById('circleName').value.trim();
    const contact = document.getElementById('circleContact').value.trim();
    if (!name || !contact) return;
    try {
        const res = await apiRequest('/circle', { method: 'POST', body: JSON.stringify({ name, contact }) });
        userData.circle.push({ id: res.id, name, contact });
        document.getElementById('circleName').value = ''; document.getElementById('circleContact').value = '';
        renderCircle();
    } catch (err) { alert('Could not add: ' + err.message); }
}

/* ---- Panic Button / SOS ---- */
async function toggleAutoAlert() {
    const val = document.getElementById('autoAlertToggle').checked;
    userData.settings.autoAlert = val;
    try {
        await apiRequest('/sos/settings', { method: 'PUT', body: JSON.stringify({ autoAlert: val }) });
    } catch (err) {
        console.error('MEDHASH: could not save auto-alert setting:', err);
    }
}

function showToast(message) {
    const toast = document.createElement('div');
    toast.className = 'toast';
    toast.textContent = message;
    document.body.appendChild(toast);
    requestAnimationFrame(() => toast.classList.add('show'));
    setTimeout(() => {
        toast.classList.remove('show');
        setTimeout(() => toast.remove(), 300);
    }, 4000);
}

async function triggerPanic() {
    if (!userData) {
        showToast('Sign in as a Victim to enable Safe Circle alerts. In a real emergency, contact local emergency services.');
        return;
    }
    const contacts = userData.circle.map(c => c.name);
    const willEmail = userData.settings.autoAlert && emailjsReady;
    if (willEmail) sendSosEmails(userData.circle, currentUser.name);
    const trigger = 'Panic Button';
    const contactsNotified = userData.settings.autoAlert ? (contacts.length ? contacts : ['No Safe Circle contacts configured']) : ['Auto-alert disabled'];
    const message = willEmail
        ? 'Real email alert sent via EmailJS to Safe Circle contacts with an email address on file.'
        : 'Simulated alert only (demo/local log) — EmailJS is not configured, or auto-alert is off, or no backend exists for anything beyond email.';
    try {
        await apiRequest('/sos', { method: 'POST', body: JSON.stringify({ trigger, contactsNotified, message }) });
        userData.sosLog.unshift({ date: new Date().toISOString(), trigger, contactsNotified, message });
        renderSosLog();
        showToast(willEmail ? '🚨 Emergency email sent to your Safe Circle — check your SOS Log.' : '🚨 SOS logged — check your SOS Log.');
    } catch (err) {
        showToast('Could not log SOS: ' + err.message);
    }
}

function renderSosLog() {
    const list = document.getElementById('sosLogList');
    if (!userData) { list.innerHTML = ''; return; }
    document.getElementById('autoAlertToggle').checked = userData.settings.autoAlert;
    list.innerHTML = userData.sosLog.map(e => `<li><span><strong>${new Date(e.date).toLocaleString()}</strong> — ${e.trigger}: notified ${e.contactsNotified.join(', ')}</span></li>`).join('') || '<li class="muted">No alerts yet.</li>';
}

/* ---------------------------------------------------------------------
   7B. WELLNESS SCREENING (+ optional camera demo)
--------------------------------------------------------------------- */
function renderWellnessTool() {
    document.getElementById('wellnessResult').innerHTML = '';
    document.getElementById('cameraMessage').textContent = '';
}

function runWellnessCheck() {
    let score = 0;
    for (let i = 1; i <= 5; i++) score += Number(document.getElementById('wq' + i).value);
    const box = document.getElementById('wellnessResult');
    if (score <= 3) {
        box.innerHTML = `<div class="alert-box good"><strong>Wellness screening result:</strong><br>Your answers don't indicate a high level of distress in this simple screening. Keep taking care of your sleep, relationships, activity and wellbeing.</div>`;
    } else if (score <= 8) {
        box.innerHTML = `<div class="alert-box warn"><strong>Wellness screening result:</strong><br>Your answers suggest you may be experiencing some emotional difficulties. Consider speaking with a trusted person or professional.<br><br><button class="btn btn-secondary" id="wellnessToProf">Find Professional Support</button></div>`;
    } else {
        box.innerHTML = `<div class="alert-box warn"><strong>Wellness screening result:</strong><br>Your answers suggest significant distress. This is <strong>not a diagnosis</strong>. Consider speaking with a qualified mental-health professional as soon as possible.<br><br><button class="btn btn-secondary" id="wellnessToProf">Connect With Professional</button></div>`;
    }
    const toProf = document.getElementById('wellnessToProf');
    if (toProf) toProf.onclick = () => switchTool('professionals');
}

let cameraStream = null;
async function startCameraTool() {
    const msg = document.getElementById('cameraMessage');
    try {
        cameraStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
        const video = document.getElementById('cameraVideo');
        video.srcObject = cameraStream;
        video.style.display = 'block';
        msg.textContent = 'Camera is active. Nothing is recorded — this only demonstrates the integration.';
    } catch (e) {
        msg.textContent = 'Camera permission was not granted, or no camera is available.';
    }
}
function stopCameraTool() {
    if (cameraStream) { cameraStream.getTracks().forEach(t => t.stop()); cameraStream = null; }
    const video = document.getElementById('cameraVideo');
    if (video) video.style.display = 'none';
}

/* ---------------------------------------------------------------------
   7B2. MIND GAMES
--------------------------------------------------------------------- */
function shuffleArr(arr) {
    for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
}

let currentGameTab = 'memory';

function renderGamesTool() {
    switchGameTab('memory');
}

function switchGameTab(tab) {
    currentGameTab = tab;
    document.querySelectorAll('.game-tab').forEach(b => b.classList.toggle('active', b.dataset.game === tab));
    document.querySelectorAll('.game-view').forEach(v => v.classList.toggle('active', v.dataset.gameview === tab));
    if (tab === 'memory') newMemoryGame();
    else if (tab === 'breathe') resetGameBreathe();
    else if (tab === 'words') newWordPuzzle();
    else if (tab === 'focus') resetFocusGame();
}

/* ---- Memory Cards ---- */
const MEMORY_EMOJI = ['🌸', '🌈', '🦋', '🌻', '🍀', '🌙', '⭐', '🎈'];
let memCards = [], memFlipped = [], memMoves = 0, memMatches = 0, memLock = false;

function newMemoryGame() {
    const pairs = shuffleArr([...MEMORY_EMOJI, ...MEMORY_EMOJI]);
    memCards = pairs.map((emoji, id) => ({ id, emoji, flipped: false, matched: false }));
    memFlipped = []; memMoves = 0; memMatches = 0; memLock = false;
    document.getElementById('memMsg').textContent = '';
    renderMemoryGrid();
    updateMemStats();
}
function updateMemStats() {
    document.getElementById('memMoves').textContent = `Moves: ${memMoves}`;
    document.getElementById('memMatches').textContent = `Matches: ${memMatches}/${MEMORY_EMOJI.length}`;
}
function renderMemoryGrid() {
    const grid = document.getElementById('memoryGrid');
    grid.innerHTML = memCards.map(c =>
        `<div class="memory-card ${c.flipped || c.matched ? 'flipped' : ''} ${c.matched ? 'matched' : ''}" data-id="${c.id}">${c.flipped || c.matched ? c.emoji : ''}</div>`
    ).join('');
    grid.querySelectorAll('.memory-card').forEach(el => el.onclick = () => flipMemCard(+el.dataset.id));
}
function flipMemCard(id) {
    if (memLock) return;
    const card = memCards.find(c => c.id === id);
    if (!card || card.flipped || card.matched) return;
    card.flipped = true;
    memFlipped.push(id);
    renderMemoryGrid();
    if (memFlipped.length === 2) {
        memMoves++; updateMemStats();
        memLock = true;
        const [a, b] = memFlipped.map(i => memCards.find(c => c.id === i));
        if (a.emoji === b.emoji) {
            a.matched = true; b.matched = true; memMatches++;
            memFlipped = []; memLock = false;
            renderMemoryGrid(); updateMemStats();
            if (memMatches === MEMORY_EMOJI.length) {
                document.getElementById('memMsg').textContent = `🎉 Solved in ${memMoves} moves!`;
            }
        } else {
            setTimeout(() => {
                a.flipped = false; b.flipped = false; memFlipped = []; memLock = false;
                renderMemoryGrid();
            }, 800);
        }
    }
}

/* ---- Breathing Bubble ---- */
let gameBreatheTimer = null, gameBreathePhase = 0, gameBreathCount = 0;
const BUBBLE_COLORS = [
    'linear-gradient(135deg, #ff7f6b, #ffb703)',
    'linear-gradient(135deg, #4fb0d9, #5f9ea0)',
    'linear-gradient(135deg, #b185db, #5f9ea0)',
    'linear-gradient(135deg, #35b98f, #4fb0d9)'
];
function resetGameBreathe() {
    if (gameBreatheTimer) { clearInterval(gameBreatheTimer); gameBreatheTimer = null; }
    gameBreathePhase = 0; gameBreathCount = 0;
    document.getElementById('gameBreatheToggle').textContent = 'Start Breathing';
    document.getElementById('gameBubbleLabel').textContent = 'Start';
    document.getElementById('gameBreathCount').textContent = 'Breaths completed: 0';
    document.getElementById('gameBubble').style.transform = 'scale(1)';
    document.getElementById('gameBubble').style.background = BUBBLE_COLORS[0];
}
function toggleGameBreathe() {
    const btn = document.getElementById('gameBreatheToggle');
    if (gameBreatheTimer) {
        clearInterval(gameBreatheTimer); gameBreatheTimer = null;
        btn.textContent = 'Start Breathing';
        document.getElementById('gameBubbleLabel').textContent = 'Start';
        document.getElementById('gameBubble').style.transform = 'scale(1)';
        return;
    }
    btn.textContent = 'Stop';
    const phases = ['Inhale', 'Hold', 'Exhale', 'Hold'];
    const scales = [1.5, 1.5, 1, 1];
    gameBreathePhase = 0;
    let colorIdx = 0;
    const step = () => {
        document.getElementById('gameBubbleLabel').textContent = phases[gameBreathePhase];
        document.getElementById('gameBubble').style.transform = `scale(${scales[gameBreathePhase]})`;
        if (gameBreathePhase === 0) {
            document.getElementById('gameBubble').style.background = BUBBLE_COLORS[colorIdx % BUBBLE_COLORS.length];
            colorIdx++;
        }
        if (gameBreathePhase === 3) {
            gameBreathCount++;
            document.getElementById('gameBreathCount').textContent = `Breaths completed: ${gameBreathCount}`;
        }
        gameBreathePhase = (gameBreathePhase + 1) % phases.length;
    };
    step();
    gameBreatheTimer = setInterval(step, 4000);
}

/* ---- Positive Word Puzzle ---- */
const POSITIVE_WORDS = ['HOPE', 'CALM', 'BRAVE', 'SHINE', 'GROW', 'PEACE', 'SMILE', 'TRUST', 'KIND', 'STRONG', 'BLOOM', 'GRATEFUL', 'JOY', 'WORTHY', 'LIGHT'];
const WORD_PALETTE = ['#ff7f6b', '#ffb703', '#35b98f', '#4fb0d9', '#b185db'];
let wordCurrent = '', wordStreak = 0;

function scrambleWord(w) {
    if (w.length <= 1) return w;
    let scrambled;
    do { scrambled = shuffleArr(w.split('')).join(''); } while (scrambled === w);
    return scrambled;
}
function newWordPuzzle() {
    wordCurrent = POSITIVE_WORDS[Math.floor(Math.random() * POSITIVE_WORDS.length)];
    const scrambled = scrambleWord(wordCurrent);
    document.getElementById('wordTiles').innerHTML = scrambled.split('').map((ch, i) =>
        `<div class="word-tile" style="background:${WORD_PALETTE[i % WORD_PALETTE.length]}">${ch}</div>`).join('');
    document.getElementById('wordGuessInput').value = '';
    document.getElementById('wordMsg').textContent = '';
    document.getElementById('wordStreak').textContent = `Streak: ${wordStreak}`;
}
function checkWordGuess() {
    const guess = document.getElementById('wordGuessInput').value.trim().toUpperCase();
    const msg = document.getElementById('wordMsg');
    if (!guess) return;
    if (guess === wordCurrent) {
        wordStreak++;
        msg.textContent = '🎉 Correct!'; msg.className = 'form-msg ok';
        setTimeout(newWordPuzzle, 1100);
    } else {
        msg.textContent = 'Not quite — try again, or use a hint.'; msg.className = 'form-msg';
    }
}
function hintWordPuzzle() {
    document.getElementById('wordGuessInput').value = wordCurrent[0];
    document.getElementById('wordGuessInput').focus();
}
function skipWordPuzzle() {
    wordStreak = 0;
    newWordPuzzle();
}

/* ---- Colour & Pattern Focus ---- */
const FOCUS_COLORS = ['#ff7f6b', '#ffb703', '#35b98f', '#4fb0d9', '#b185db', '#5f9ea0'];
let focusSequence = [], focusUserIndex = 0, focusLevel = 0, focusAccepting = false;

function renderFocusGrid() {
    document.getElementById('focusGrid').innerHTML = FOCUS_COLORS.map((c, i) =>
        `<div class="focus-tile" data-idx="${i}" style="background:${c}"></div>`).join('');
    document.querySelectorAll('#focusGrid .focus-tile').forEach(el => el.onclick = () => handleFocusClick(+el.dataset.idx));
}
function resetFocusGame() {
    focusSequence = []; focusUserIndex = 0; focusLevel = 0; focusAccepting = false;
    document.getElementById('focusLevel').textContent = 'Level: 0';
    document.getElementById('focusStartBtn').textContent = '▶️ Start';
    renderFocusGrid();
}
function startFocusGame() {
    focusSequence = []; focusLevel = 0;
    document.getElementById('focusStartBtn').textContent = '🔁 Restart';
    nextFocusRound();
}
function nextFocusRound() {
    focusLevel++;
    document.getElementById('focusLevel').textContent = `Level: ${focusLevel}`;
    focusSequence.push(Math.floor(Math.random() * FOCUS_COLORS.length));
    focusUserIndex = 0;
    playFocusSequence();
}
function playFocusSequence() {
    focusAccepting = false;
    const tiles = document.querySelectorAll('#focusGrid .focus-tile');
    let i = 0;
    const interval = setInterval(() => {
        if (i < focusSequence.length) {
            const tile = tiles[focusSequence[i]];
            tile.classList.add('lit');
            setTimeout(() => tile.classList.remove('lit'), 400);
            i++;
        } else {
            clearInterval(interval);
            focusAccepting = true;
        }
    }, 700);
}
function handleFocusClick(idx) {
    if (!focusAccepting) return;
    const tiles = document.querySelectorAll('#focusGrid .focus-tile');
    tiles[idx].classList.add('lit');
    setTimeout(() => tiles[idx].classList.remove('lit'), 200);
    if (idx === focusSequence[focusUserIndex]) {
        focusUserIndex++;
        if (focusUserIndex === focusSequence.length) {
            focusAccepting = false;
            setTimeout(nextFocusRound, 700);
        }
    } else {
        focusAccepting = false;
        document.getElementById('focusLevel').textContent = `Game over — you reached level ${focusLevel}. Tap Restart to try again.`;
        document.getElementById('focusStartBtn').textContent = '🔁 Restart';
    }
}

/* ---------------------------------------------------------------------
   7C. FIND PROFESSIONALS
--------------------------------------------------------------------- */
let profCoords = null;

function renderProfessionalHistory() {
    const hist = document.getElementById('professionalHistory');
    hist.innerHTML = userData.professionalRequests.slice().reverse().map(r =>
        `<li><span>${r.type} — requested ${new Date(r.date).toLocaleString()}</span></li>`).join('') || '<li class="muted">No requests yet.</li>';
}

function renderProfessionalsTool() {
    document.getElementById('professionalMessage').style.display = 'none';
    document.getElementById('profSearchResults').innerHTML = '';
    document.getElementById('profLocationInput').value = '';
    document.getElementById('profLocationStatus').textContent = 'We only use this to build a live map/search link — nothing is sent to a server or stored.';
    profCoords = null;
    renderProfessionalHistory();
}

function useMyLocationForProfessionals() {
    const status = document.getElementById('profLocationStatus');
    if (!navigator.geolocation) { status.textContent = 'Geolocation is not supported by this browser — please type your city instead.'; return; }
    status.textContent = '📍 Requesting your live location…';
    navigator.geolocation.getCurrentPosition(
        (position) => {
            profCoords = { lat: position.coords.latitude, lng: position.coords.longitude };
            status.textContent = '📍 Location captured — pick a profession below.';
        },
        () => { status.textContent = 'Unable to access your location. Please type your city or area instead.'; },
        { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 }
    );
}

async function requestProfessional(type) {
    const locText = document.getElementById('profLocationInput').value.trim();
    if (!locText && !profCoords) {
        document.getElementById('profLocationStatus').textContent = '⚠️ Please enter your city/area or tap "Use My Location" first, so we can find professionals actually near you.';
        document.getElementById('profLocationInput').focus();
        return;
    }

    try {
        const res = await apiRequest('/professionals', { method: 'POST', body: JSON.stringify({ type }) });
        userData.professionalRequests.push({ id: res.id, type, date: new Date().toISOString() });
    } catch (err) {
        document.getElementById('professionalMessage').style.display = 'block';
        document.getElementById('professionalMessage').textContent = 'Could not log request: ' + err.message;
        return;
    }
    const box = document.getElementById('professionalMessage');
    box.style.display = 'block';
    box.innerHTML = `<strong>${type}</strong> — your request has been logged locally. In a production version this would connect you to a secure appointment / video-consultation backend with verified professionals.`;

    const query = locText ? `${type} near ${locText}` : `${type} near me`;
    const mapsUrl = profCoords
        ? `https://www.google.com/maps/search/${encodeURIComponent(type)}/@${profCoords.lat},${profCoords.lng},13z`
        : `https://www.google.com/maps/search/${encodeURIComponent(query)}`;
    const searchUrl = `https://www.google.com/search?q=${encodeURIComponent(query)}`;
    document.getElementById('profSearchResults').innerHTML = `
        <div class="hospital">
            <h3>🔎 Real ${type}s near ${locText || 'you'}</h3>
            <p>MEDHASH doesn't maintain its own directory of doctors — these open live, real results so you can find and verify a licensed professional yourself.</p>
            <div class="hero-actions" style="justify-content:flex-start;">
                <a href="${mapsUrl}" target="_blank" rel="noopener noreferrer"><button class="btn btn-primary">Open on Google Maps</button></a>
                <a href="${searchUrl}" target="_blank" rel="noopener noreferrer"><button class="btn btn-secondary">Search on Google</button></a>
            </div>
        </div>`;
    renderProfessionalHistory();
}

/* ---------------------------------------------------------------------
   7D. NEARBY HOSPITALS (live geolocation)
--------------------------------------------------------------------- */
function renderHospitalsTool() { /* static until the user requests location */ }

function getLocationTool() {
    const result = document.getElementById('locationResult');
    if (!navigator.geolocation) { result.textContent = 'Geolocation is not supported by this browser.'; return; }
    result.textContent = '📍 Requesting your live location…';
    navigator.geolocation.getCurrentPosition(
        (position) => {
            const { latitude, longitude } = position.coords;
            result.innerHTML = `<strong>Location detected.</strong><br>Latitude: ${latitude.toFixed(5)}<br>Longitude: ${longitude.toFixed(5)}<br><br>Searching for nearby hospitals…`;
            const mapsURL = `https://www.google.com/maps/search/hospitals/@${latitude},${longitude},14z`;
            document.getElementById('hospitalList').innerHTML = `
                <div class="hospital">
                    <h3>🏥 Nearby Hospitals</h3>
                    <p>Your location has been detected. Open the map to see hospitals around you.</p>
                    <a href="${mapsURL}" target="_blank" rel="noopener noreferrer"><button class="btn btn-primary">Open Nearby Hospitals</button></a>
                </div>`;
        },
        () => { result.textContent = 'Unable to access your location. Please allow location permission in your browser.'; },
        { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 }
    );
}

/* ---------------------------------------------------------------------
   7E. UNIVERSAL CALENDAR + LIVE CLOCK
--------------------------------------------------------------------- */
function updateLiveClock() {
    const el = document.getElementById('liveClockWidget');
    if (!el) return;
    const now = new Date();
    const date = now.toLocaleDateString(undefined, { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
    el.innerHTML = date + '<br>' + now.toLocaleTimeString();
}

let ucDate = new Date();
let ucSelected = null;
const MONTH_NAMES = ['January','February','March','April','May','June','July','August','September','October','November','December'];

function renderCalendarTool() {
    updateLiveClock();
    const year = ucDate.getFullYear(), month = ucDate.getMonth();
    document.getElementById('ucTitle').textContent = MONTH_NAMES[month] + ' ' + year;
    const daysEl = document.getElementById('ucDays');
    daysEl.innerHTML = '';
    const firstDay = new Date(year, month, 1).getDay();
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const today = new Date();
    for (let i = 0; i < firstDay; i++) {
        const empty = document.createElement('div');
        empty.className = 'uc-day uc-empty';
        daysEl.appendChild(empty);
    }
    for (let day = 1; day <= daysInMonth; day++) {
        const div = document.createElement('div');
        div.className = 'uc-day';
        div.textContent = day;
        if (day === today.getDate() && month === today.getMonth() && year === today.getFullYear()) div.classList.add('uc-today');
        div.onclick = () => {
            daysEl.querySelectorAll('.uc-day').forEach(d => d.classList.remove('uc-selected'));
            div.classList.add('uc-selected');
            ucSelected = `${day} ${MONTH_NAMES[month]} ${year}`;
            document.getElementById('ucSelectedDate').textContent = ucSelected;
        };
        daysEl.appendChild(div);
    }
}
function ucPrevMonth() { ucDate.setMonth(ucDate.getMonth() - 1); renderCalendarTool(); }
function ucNextMonth() { ucDate.setMonth(ucDate.getMonth() + 1); renderCalendarTool(); }

/* ---------------------------------------------------------------------
   7F. BASIC PROFILE (+ optional photo)
--------------------------------------------------------------------- */
let pendingPhoto = null;

function renderProfileTool() {
    const p = userData.profile || {};
    document.getElementById('profileName').value = p.name || '';
    document.getElementById('profileAge').value = p.age || '';
    document.getElementById('profilePhone').value = p.phone || '';
    document.getElementById('profileEmail').value = p.email || '';
    document.getElementById('profileCity').value = p.city || '';
    document.getElementById('profileEmergency').value = p.emergency || '';
    document.getElementById('profileMsg').textContent = '';
    document.getElementById('profilePhotoInput').value = '';
    pendingPhoto = p.photo || null;
    updatePhotoPreview();
    if (p.name) displayProfileBox(p); else document.getElementById('profileDisplay').style.display = 'none';
}

function updatePhotoPreview() {
    const img = document.getElementById('profilePhotoPreview');
    const placeholder = document.getElementById('profilePhotoPlaceholder');
    const removeBtn = document.getElementById('removePhotoBtn');
    if (pendingPhoto) {
        img.src = pendingPhoto; img.style.display = 'block';
        placeholder.style.display = 'none'; removeBtn.style.display = 'inline-block';
    } else {
        img.style.display = 'none'; placeholder.style.display = 'flex'; removeBtn.style.display = 'none';
    }
}

function handlePhotoSelect(e) {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
        const img = new Image();
        img.onload = () => {
            const maxDim = 240;
            let w = img.width, h = img.height;
            if (w > h && w > maxDim) { h = Math.round(h * maxDim / w); w = maxDim; }
            else if (h >= w && h > maxDim) { w = Math.round(w * maxDim / h); h = maxDim; }
            const canvas = document.createElement('canvas');
            canvas.width = w; canvas.height = h;
            canvas.getContext('2d').drawImage(img, 0, 0, w, h);
            pendingPhoto = canvas.toDataURL('image/jpeg', 0.82);
            updatePhotoPreview();
        };
        img.src = reader.result;
    };
    reader.readAsDataURL(file);
}

function removePhoto() {
    pendingPhoto = null;
    document.getElementById('profilePhotoInput').value = '';
    updatePhotoPreview();
}

async function saveProfileTool() {
    const p = {
        name: document.getElementById('profileName').value.trim(),
        age: document.getElementById('profileAge').value.trim(),
        phone: document.getElementById('profilePhone').value.trim(),
        email: document.getElementById('profileEmail').value.trim(),
        city: document.getElementById('profileCity').value.trim(),
        emergency: document.getElementById('profileEmergency').value.trim(),
        photo: pendingPhoto
    };
    try {
        await apiRequest('/profile', { method: 'PUT', body: JSON.stringify({ ...p, age: p.age ? +p.age : null }) });
        userData.profile = p;
        document.getElementById('profileMsg').textContent = 'Profile saved.';
        displayProfileBox(p);
    } catch (err) {
        document.getElementById('profileMsg').textContent = 'Could not save: ' + err.message;
    }
}
function displayProfileBox(p) {
    const box = document.getElementById('profileDisplay');
    box.style.display = 'block';
    box.innerHTML = '';
    const rows = [['Name', p.name], ['Age', p.age], ['Phone', p.phone], ['Email', p.email], ['City', p.city], ['Emergency Contact', p.emergency]];
    rows.forEach(([label, val]) => {
        const line = document.createElement('p');
        const strong = document.createElement('strong');
        strong.textContent = label + ': ';
        line.appendChild(strong);
        line.appendChild(document.createTextNode(val || '—'));
        box.appendChild(line);
    });
}

/* ---------------------------------------------------------------------
   9. FLOATING PANELS: ASSISTANT (chat / breathe / ground), SAFE CIRCLE
--------------------------------------------------------------------- */
function openPanel(id) { document.getElementById(id).classList.add('open'); }
function closePanel(id) { document.getElementById(id).classList.remove('open'); }
function togglePanel(id) { document.getElementById(id).classList.toggle('open'); }

function switchFpTab(tab) {
    document.querySelectorAll('#assistantPanel .fp-tab').forEach(b => b.classList.toggle('active', b.dataset.fptab === tab));
    document.querySelectorAll('#assistantPanel .fp-view').forEach(v => v.classList.toggle('active', v.dataset.fpview === tab));
}

function assistantRespond(text) {
    const chat = document.getElementById('assistantChat');
    appendBubble(chat, text, 'user');
    let reply;
    if (checkCrisisLanguage(text)) {
        reply = `I hear you, and I'm really glad you told me. You deserve support right now. ${crisisMessage('').replace(/<[^>]+>/g, ' ')}`.trim();
    } else {
        const low = text.toLowerCase();
        if (/(sad|down|depress|low|cry)/.test(low)) reply = "That sounds heavy. Would it help to try a breathing exercise, or log this in today's check-in so we can track it?";
        else if (/(anxious|panic|worried|nervous|stress)/.test(low)) reply = "Let's slow things down together — try the Grounding tab above, it walks through the 5-4-3-2-1 technique.";
        else if (/(happy|good|great|excited)/.test(low)) reply = "That's wonderful to hear! Consider noting what's going well in today's check-in — it helps Pattern Discovery learn what works for you.";
        else reply = "Thanks for sharing that. I'm a simple on-device assistant, not a therapist — but I'm here to listen, and your Safe Circle or a counsellor are just a tap away.";
    }
    appendBubble(chat, reply, 'ai');
}

function initAssistantGreeting() {
    const chat = document.getElementById('assistantChat');
    if (chat.children.length === 0) appendBubble(chat, "Hi, I'm your MEDHASH assistant 🌿. Tell me how you're feeling, or use the Breathe / Grounding tabs above.", 'ai');
}

/* ---- Breathing exercise ---- */
function toggleBreathe() {
    const btn = document.getElementById('breatheToggle');
    if (breatheTimer) {
        clearInterval(breatheTimer); breatheTimer = null;
        btn.textContent = 'Start Breathing Exercise';
        document.getElementById('breatheLabel').textContent = 'Start';
        document.getElementById('breatheCircle').style.transform = 'scale(1)';
        return;
    }
    btn.textContent = 'Stop';
    const phases = ['Inhale', 'Hold', 'Exhale', 'Hold'];
    const scales = [1.4, 1.4, 1, 1];
    breathePhase = 0;
    const step = () => {
        document.getElementById('breatheLabel').textContent = phases[breathePhase];
        document.getElementById('breatheCircle').style.transform = `scale(${scales[breathePhase]})`;
        breathePhase = (breathePhase + 1) % phases.length;
    };
    step();
    breatheTimer = setInterval(step, 4000);
}

/* ---- Grounding 5-4-3-2-1 ---- */
const GROUND_STEPS = [
    '👀 Name 5 things you can see around you.',
    '✋ Name 4 things you can touch.',
    '👂 Name 3 things you can hear.',
    '👃 Name 2 things you can smell.',
    '👅 Name 1 thing you can taste.',
    '🌿 Nice work. Take one more slow breath.'
];
function nextGroundStep() {
    groundStepIdx = (groundStepIdx + 1) % GROUND_STEPS.length;
    document.getElementById('groundingSteps').textContent = GROUND_STEPS[groundStepIdx];
}

/* ---------------------------------------------------------------------
   10. COUNSELOR DASHBOARD
--------------------------------------------------------------------- */
let counselorPatients = [];

function getPatientAlerts(client) {
    const alerts = [];
    const history = client.moodHistory;
    const lastEntry = history[history.length - 1];
    const daysSinceCheckin = lastEntry ? Math.floor((Date.now() - new Date(lastEntry.date).getTime()) / 86400000) : Infinity;
    if (daysSinceCheckin >= 1) alerts.push({ label: 'No Check-in', action: 'Contact' });
    const recent = avg(history.slice(-3).map(h => h.mood));
    const earlier = avg(history.slice(0, Math.max(1, history.length - 3)).map(h => h.mood));
    if (recent != null && earlier != null && recent <= earlier - 1.5) alerts.push({ label: 'Mood ↓', action: 'Review' });
    return alerts;
}

function generateCopilotBriefing(client) {
    const history = client.moodHistory;
    const recent = avg(history.slice(-3).map(h => h.mood));
    const earlier = avg(history.slice(0, Math.max(1, history.length - 3)).map(h => h.mood));
    const changes = [];
    if (recent != null && earlier != null) {
        if (recent <= earlier - 1.5) changes.push(`Mood has dropped from an average of ${earlier.toFixed(1)} to ${recent.toFixed(1)} over the last 3 entries.`);
        else if (recent >= earlier + 1.5) changes.push(`Mood has improved from an average of ${earlier.toFixed(1)} to ${recent.toFixed(1)} over the last 3 entries.`);
        else changes.push('Mood has stayed fairly stable recently.');
    }
    const tagCounts = {};
    history.forEach(h => (h.tags || []).forEach(t => tagCounts[t] = (tagCounts[t] || 0) + 1));
    const topTag = Object.entries(tagCounts).sort((a, b) => b[1] - a[1])[0];
    if (topTag) changes.push(`"${topTag[0]}" has been the most frequently logged theme (${topTag[1]} time${topTag[1] > 1 ? 's' : ''}).`);
    const lastEntry = history[history.length - 1];
    const daysSince = lastEntry ? Math.floor((Date.now() - new Date(lastEntry.date).getTime()) / 86400000) : null;
    if (daysSince != null && daysSince >= 1) changes.push(`No check-in logged for ${daysSince} day${daysSince > 1 ? 's' : ''}.`);

    const questions = [];
    if (topTag) questions.push(`How have things been with ${topTag[0].toLowerCase()} lately?`);
    if (recent != null && recent <= 4) questions.push('What has felt hardest to manage this week?');
    if (daysSince != null && daysSince >= 1) questions.push("What's made it difficult to check in recently?");
    questions.push("What would feel most helpful to focus on in today's session?");

    const overall = avg(history.map(h => h.mood));
    const summary = `${client.name} has an average mood of ${(overall || 0).toFixed(1)}/10 over the last ${history.length} logged days` +
        (topTag ? `, most frequently referencing "${topTag[0]}"` : '') +
        (daysSince != null && daysSince >= 1 ? `. No check-in for ${daysSince} day${daysSince > 1 ? 's' : ''}` : '') +
        (client.flagged ? '. Flagged for urgent follow-up' : '') + '.';

    return { changes, questions: questions.slice(0, 3), summary };
}

async function renderCounselorDashboard() {
    if (currentUser) document.getElementById('counselorProfileName').textContent = currentUser.name;
    try {
        counselorPatients = await apiRequest('/patients');
    } catch (err) {
        console.error('MEDHASH: could not load patients:', err);
        counselorPatients = [];
    }
    renderCounselorStats(counselorPatients);
    renderAttentionList(counselorPatients);
    drawWellbeingOverview(counselorPatients);
    renderScheduleList(counselorPatients);
    renderPatientList();
    renderClientDetail();
}

function renderCounselorStats(clients) {
    const totalPatients = clients.length;
    const priorityAlerts = clients.filter(c => getPatientAlerts(c).length > 0).length;
    const sessionsToday = clients.filter(c => c.sessionTime).length;
    document.getElementById('counselorAlertBadge').textContent = priorityAlerts;
    document.getElementById('counselorStats').innerHTML = `
        <div class="stat-card accent-sky"><span class="stat-num">${totalPatients}</span><span class="stat-label">Total Patients</span></div>
        <div class="stat-card accent-coral"><span class="stat-num">${priorityAlerts}</span><span class="stat-label">Priority Alerts</span></div>
        <div class="stat-card accent-mint"><span class="stat-num">${sessionsToday}</span><span class="stat-label">Sessions Today</span></div>`;
}

function renderAttentionList(clients) {
    const rows = [];
    clients.forEach(c => getPatientAlerts(c).forEach(a => rows.push({ client: c, alert: a })));
    const list = document.getElementById('attentionList');
    list.innerHTML = rows.length
        ? rows.map(r => `<li><span><strong>${r.client.name}</strong> — ${r.alert.label}</span><button data-review="${r.client.id}">${r.alert.action}</button></li>`).join('')
        : '<li class="muted">No patients need attention right now. 🎉</li>';
    list.querySelectorAll('[data-review]').forEach(btn => btn.onclick = () => focusClient(btn.dataset.review));
}

function drawWellbeingOverview(clients) {
    const byDate = {};
    clients.forEach(c => c.moodHistory.forEach(h => {
        const key = new Date(h.date).toDateString();
        (byDate[key] = byDate[key] || []).push(h.mood);
    }));
    const days = Object.keys(byDate).sort((a, b) => new Date(a) - new Date(b));
    const aggregateEntries = days.map(d => ({ date: d, mood: avg(byDate[d]) }));
    drawTrend(document.getElementById('wellbeingCanvas'), aggregateEntries, null);
}

function renderScheduleList(clients) {
    const scheduled = clients.filter(c => c.sessionTime).sort((a, b) => a.sessionTime.localeCompare(b.sessionTime));
    const list = document.getElementById('scheduleList');
    list.innerHTML = scheduled.length
        ? scheduled.map(c => `<li><span><strong>${c.sessionTime}</strong> — ${c.name}</span><button data-review="${c.id}">Open</button></li>`).join('')
        : '<li class="muted">No sessions scheduled today.</li>';
    list.querySelectorAll('[data-review]').forEach(btn => btn.onclick = () => focusClient(btn.dataset.review));
}

async function addPatient() {
    const name = document.getElementById('newPatientName').value.trim();
    const age = document.getElementById('newPatientAge').value.trim();
    const mood = +document.getElementById('newPatientMood').value;
    const msg = document.getElementById('addPatientMsg');
    if (!name) { msg.textContent = 'Please enter a patient name.'; msg.className = 'form-msg'; return; }

    try {
        await apiRequest('/patients', { method: 'POST', body: JSON.stringify({ name, age: age ? +age : null, initialMood: mood }) });
        document.getElementById('newPatientName').value = '';
        document.getElementById('newPatientAge').value = '';
        document.getElementById('newPatientMood').value = 5;
        document.getElementById('newPatientMoodVal').textContent = '5';
        msg.textContent = `${name} was added to your patient list.`;
        msg.className = 'form-msg ok';
        await renderCounselorDashboard();
    } catch (err) {
        msg.textContent = 'Could not add patient: ' + err.message; msg.className = 'form-msg';
    }
}

let activeClientId = null;
let patientSearchTerm = '', patientFilterMode = 'all', patientSortMode = 'name';

function renderPatientList() {
    let clients = counselorPatients.slice();
    if (patientSearchTerm) clients = clients.filter(c => c.name.toLowerCase().includes(patientSearchTerm.toLowerCase()));
    if (patientFilterMode === 'attention') clients = clients.filter(c => getPatientAlerts(c).length > 0);
    if (patientFilterMode === 'flagged') clients = clients.filter(c => c.flagged);

    if (patientSortMode === 'name') clients.sort((a, b) => a.name.localeCompare(b.name));
    else if (patientSortMode === 'mood') clients.sort((a, b) => (avg(a.moodHistory.map(h => h.mood)) || 0) - (avg(b.moodHistory.map(h => h.mood)) || 0));
    else if (patientSortMode === 'recent') clients.sort((a, b) => {
        const da = a.moodHistory.length ? new Date(a.moodHistory[a.moodHistory.length - 1].date) : 0;
        const db = b.moodHistory.length ? new Date(b.moodHistory[b.moodHistory.length - 1].date) : 0;
        return db - da;
    });

    const list = document.getElementById('clientList');
    list.innerHTML = clients.map(c => {
        const alertCount = getPatientAlerts(c).length;
        return `<div class="client-item">
            <button class="client-item-main ${c.id == activeClientId ? 'active' : ''}" data-id="${c.id}">
                <span>${c.flagged ? '🚩 ' : ''}${c.name}${c.age ? ` · ${c.age}y` : ''}</span>${alertCount ? `<span class="client-alert-badge">${alertCount}</span>` : ''}
            </button>
            <button class="client-delete-btn" data-delete="${c.id}" title="Delete patient">🗑️</button>
        </div>`;
    }).join('') || '<p class="muted">No patients match your search or filter.</p>';
    list.querySelectorAll('.client-item-main').forEach(btn => btn.onclick = () => focusClient(btn.dataset.id));
    list.querySelectorAll('[data-delete]').forEach(btn => btn.onclick = (e) => { e.stopPropagation(); deletePatient(btn.dataset.delete); });
}

async function deletePatient(id) {
    const client = counselorPatients.find(c => c.id == id);
    if (!client) return;
    if (!confirm(`Remove ${client.name} from your patient list? This cannot be undone.`)) return;
    try {
        await apiRequest('/patients/' + id, { method: 'DELETE' });
        if (activeClientId == id) activeClientId = null;
        await renderCounselorDashboard();
    } catch (err) {
        alert('Could not delete: ' + err.message);
    }
}

function focusClient(id) {
    activeClientId = id;
    renderPatientList();
    renderClientDetail();
    document.getElementById('clientDetailCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function renderClientDetail() {
    const card = document.getElementById('clientDetailCard');
    const client = counselorPatients.find(c => c.id == activeClientId);
    if (!client) { card.style.display = 'none'; return; }
    card.style.display = 'block';
    document.getElementById('clientDetailName').textContent = client.name;

    const brief = generateCopilotBriefing(client);
    const detail = document.getElementById('clientDetail');
    detail.innerHTML = `
        <p class="muted">${client.age ? `Age: ${client.age}` : 'Age not recorded'}</p>
        <canvas id="clientCanvas" width="560" height="180" class="mini-chart"></canvas>
        <h4>🔄 Key changes since last session</h4>
        <div class="insight-list">${brief.changes.map(c => `<div class="insight-card">${c}</div>`).join('')}</div>
        <h4>💬 Suggested questions</h4>
        <div class="insight-list">${brief.questions.map(q => `<div class="insight-card">${q}</div>`).join('')}</div>
        <h4>📝 Draft session summary</h4>
        <div class="insight-card">${brief.summary}</div>
        <label>Session notes</label>
        <textarea id="clientNotes" rows="4">${client.notes}</textarea>
        <div class="hero-actions" style="justify-content:flex-start;margin-top:.8rem;">
            <button class="btn btn-secondary" id="saveNotesBtn">Save Notes</button>
            <button class="btn btn-outline" id="useSummaryBtn">📋 Copy Summary to Notes</button>
            <button class="btn ${client.flagged ? 'btn-outline' : 'btn-danger'}" id="flagBtn">${client.flagged ? 'Unflag' : '🚩 Flag for Urgent Follow-up'}</button>
            <button class="btn btn-danger" id="deletePatientBtn">🗑️ Delete Patient</button>
        </div>`;
    drawTrend(document.getElementById('clientCanvas'), client.moodHistory, null);

    document.getElementById('saveNotesBtn').onclick = async () => {
        const notesVal = document.getElementById('clientNotes').value;
        try {
            await apiRequest('/patients/' + client.id, { method: 'PUT', body: JSON.stringify({ notes: notesVal }) });
            client.notes = notesVal;
        } catch (err) { alert('Could not save notes: ' + err.message); }
    };
    document.getElementById('useSummaryBtn').onclick = () => {
        const notes = document.getElementById('clientNotes');
        notes.value += (notes.value ? '\n\n' : '') + brief.summary;
    };
    document.getElementById('flagBtn').onclick = async () => {
        try {
            await apiRequest('/patients/' + client.id, { method: 'PUT', body: JSON.stringify({ flagged: !client.flagged }) });
            await renderCounselorDashboard();
        } catch (err) { alert('Could not update: ' + err.message); }
    };
    document.getElementById('deletePatientBtn').onclick = () => deletePatient(client.id);
}

/* ---------------------------------------------------------------------
   11. i18n
--------------------------------------------------------------------- */
const I18N = {
en: {
    nav_home:'Home', nav_responsible:'Responsible AI',
    hero_title:"You don't have to carry it alone.",
    hero_tagline:"MEDHASH is a private, colourful, AI-assisted space to understand your mind, spot change early, and reach help fast — built for both survivors and the counsellors who support them.",
    hero_cta_victim:'I need support', hero_cta_counselor:"I'm a Counsellor",
    hero_note:'🔒 Your account is protected by a securely hashed password.',
    features_title:'Everything inside MEDHASH',
    cta_band_title:'Ready to check in with yourself?', cta_band_btn:"Get Started — it's free",
    signin_tab:'Sign In', signup_tab:'Sign Up',
    role_victim:'🧑 Victim / Individual', role_counselor:'🩺 Counsellor',
    label_email:'Email', label_password:'Password', signin_btn:'Sign In',
    label_name:'Display Name (can be anonymous)', label_confirm:'Confirm Password',
    terms_note:'I understand MEDHASH is a support prototype and not a replacement for professional or emergency care.',
    signup_btn:'Create Account',
    baseline_title:"Let's set your Mental Health Baseline",
    baseline_sub:'Short and private. Answer honestly — this becomes the line MEDHASH compares future check-ins against.',
    tool_overview:'Overview', tool_checkin:'Daily Check-In', tool_diary:'My Diary', tool_detector:'AI Change Detector', tool_whatif:'What-If Simulator',
    tool_graph:'Relationship Graph', tool_patterns:'Pattern Discovery', tool_report:'Weekly Report', tool_adaptive:'Adaptive Questions', tool_voice:'Voice Emotion',
    tool_circle:'Safe Circle', tool_sos:'SOS Log',
    tool_wellness:'Wellness Screening', tool_games:'Mind Games', gm_title:'🎮 Mind Games', gm_sub:'Playful, colourful exercises to help you relax and refocus.',
    tool_professionals:'Find Professionals', tool_hospitals:'Nearby Hospitals',
    tool_calendar:'Calendar', tool_profile:'Profile',
    ov_title:'Welcome back', ov_streak:'Day Streak 🔥', ov_baseline:'Baseline Score', ov_entries:'Check-Ins Logged', ov_calendar:'Your Streak Calendar',
    ov_report:'This Week at a Glance', ov_report_view:'View Full Weekly Report →',
    ci_title:'Daily Check-In', ci_mood_label:'How is your mood right now? (0 = very low, 10 = great)',
    ci_tags_label:"What's affecting you today?", ci_note_label:'Anything you want to note? (optional)', ci_submit:'Save Check-In',
    di_title:'My Diary', di_sub:'A private space to write freely, saved to your account.',
    di_title_label:'Title (optional)', di_content_label:"What's on your mind?", di_save:'💾 Save Entry', di_new:'📝 New Entry', di_entries:'Your Entries',
    cd_title:'AI Change Detector', cd_sub:'Compares your recent check-ins to your baseline and past week to catch shifts early.',
    wi_title:'What-If Distress Simulator', wi_sub:'A simplified illustrative model — move the sliders to see how life factors might shift predicted distress.',
    rg_title:'Emotional Relationship Graph', rg_sub:'Map the people in your life and how they make you feel.', rg_impact:'Emotional impact', rg_add:'Add Person',
    pd_title:'Pattern Discovery AI', pd_sub:'Rule-based mining across your logged check-ins.',
    wr_title:'Weekly Report', wr_tags:'Most Logged This Week', wr_insights:'Insights', wr_download:'⬇️ Download Report',
    aq_title:'Adaptive AI Question Generator', aq_restart:'Restart',
    ve_title:'Voice-Based Emotion Analysis', ve_sub:'Speak for a few seconds — MEDHASH listens locally in your browser and estimates the emotion in your words.', ve_start:'🎙️ Start Listening',
    sc_title:'Safe Circle', sc_sub:'Trusted people who get alerted if you use the Panic Button.', sc_add:'Add Contact',
    sl_title:'SOS Log', sl_sub:'A record of every alert MEDHASH has sent or logged.',
    sl_autoalert:'Auto-alert Safe Circle when the Panic Button is pressed',
    ra_title:'Responsible AI & Safety',
    ra_1_h:'🤖 How "AI" works in this prototype',
    ra_1_p:'Every AI-labelled feature here (Change Detector, Pattern Discovery, Adaptive Questions, What-If Simulator, Voice Emotion) is a transparent, rule-based simulation that runs in your browser. Nothing is a clinical diagnostic tool.',
    ra_2_h:'🔒 Privacy & Data Storage',
    ra_2_p:"Your check-ins, diary, baseline, and other entries are stored in a MySQL database via MEDHASH's own backend server, associated with your account. Passwords are hashed (bcrypt) and never stored in plain text, but the content of your entries itself is not end-to-end encrypted — the site operator's database can read it, the same way most conventional apps work. Resetting your password does not affect or erase your existing data.",
    ra_3_h:'🚨 About SOS & the Panic Button',
    ra_3_p:'If the site owner has connected a real email service, the Panic Button can send a genuine email to Safe Circle contacts with an email address on file — otherwise it is only logged in the database. Either way, this is not a monitored emergency line: in a real emergency, always contact local emergency services directly.',
    ra_4_h:'☎️ Crisis Resources', ra_4_other:"Elsewhere — please search for your country's crisis helpline, or contact local emergency services.",
    ra_5_h:'🌍 Accessibility & Language', ra_5_p:'Interface labels are available in English, Hindi, Spanish, Telugu, Tamil, Kannada, Punjabi, Bengali and Bhojpuri. AI-generated insights are currently produced in English.',
    footer_disclaimer:'MEDHASH is a student/portfolio prototype and is not a licensed medical or crisis-response service. If you are in danger, contact local emergency services immediately.',
    intro_ok:'Got it, continue',
    fp_assistant_title:'🌿 MEDHASH Assistant', fp_tab_chat:'Chat', fp_tab_breathe:'Breathe', fp_tab_ground:'Grounding',
    fp_breathe_sub:'Follow the circle. Inhale as it grows, exhale as it shrinks.', fp_breathe_btn:'Start Breathing Exercise',
    fp_ground_sub:'5-4-3-2-1 grounding technique', fp_ground_btn:'Next Step',
    fp_circle_title:'🛡️ Safe Circle', fp_circle_sos:'🚨 Send SOS to Safe Circle'
},
hi: {
    nav_home:'होम', nav_responsible:'ज़िंमेदार AI',
    hero_title:'आपको यह अकेले सहना नहीं है।',
    hero_tagline:'MEDHASH एक निजी, रंगीन और AI-सहायता प्राप्त स्थल है जो आपके मन को समझने, बदलाव जल्दी पकड़ने और मदद तक पहुंचने में मदद करता है।',
    hero_cta_victim:'मुझे मदद चाहिए', hero_cta_counselor:'मैं एक काउंसलर हूं',
    hero_note:'🔒 यह पूरी तरह आपके ब्राउज़र में चलता है। आपकी प्रविष्टियां इस डिवाइस पर एन्क्रिप्ट रहती हैं।',
    features_title:'MEDHASH की सभी सुविधाएं',
    cta_band_title:'खुद को चेक करने के लिए तैयार हैं?', cta_band_btn:'शुरू करें — यह मुफ्त है',
    signin_tab:'साइन इन', signup_tab:'साइन अप',
    role_victim:'🧑 पीड़ित व्यक्ति', role_counselor:'🩺 काउंसलर',
    label_email:'ईमेल', label_password:'पासवर्ड', signin_btn:'साइन इन',
    label_name:'नाम (गुमनाम हो सकता है)', label_confirm:'पासवर्ड दोहराएं',
    terms_note:'मैं समझता/समझती हूं कि MEDHASH एक सपोर्ट प्रोटोटाइप है, पेशेवर या आपातकालीन देखभाल का विकल्प नहीं।',
    signup_btn:'खाता बनाएं',
    baseline_title:'चलिए आपका मस्तिष्क स्वास्थ्य बेसलाइन तय करें',
    baseline_sub:'छोटा, निजी, और केवल इस डिवाइस पर एन्क्रिप्ट स्टोर होता है। ईमानदारी से जवाब दें।',
    tool_overview:'अवलोकन', tool_checkin:'दैनिक चेक-इन', tool_diary:'मेरी डायरी', tool_detector:'AI बदलाव डिटेक्टर', tool_whatif:'व्हॉट-इफ सिमुलेटर',
    tool_graph:'रिश्ता ग्राफ', tool_patterns:'पैटर्न डिस्कवरी', tool_report:'साप्ताहिक रिपोर्ट', tool_adaptive:'एडेप्टिव प्रश्न', tool_voice:'वॉयस इमोशन',
    tool_circle:'सेफ सर्कल', tool_sos:'SOS लॉग',
    tool_wellness:'वेलनेस स्क्रीनिंग', tool_games:'माइंड गेम्स', gm_title:'🎮 माइंड गेम्स', gm_sub:'आराम और ध्यान केंद्रित करने के लिए रंगीन खेल।',
    tool_professionals:'विशेषज्ञ खोजें', tool_hospitals:'नज़दीकी अस्पताल',
    tool_calendar:'कैलेंडर', tool_profile:'प्रोफ़ाइल',
    ov_title:'वापस स्वागत है', ov_streak:'दिन स्ट्रीक 🔥', ov_baseline:'बेसलाइन स्कोर', ov_entries:'दर्ज चेक-इन', ov_calendar:'आपका स्ट्रीक कैलेंडर',
    ov_report:'इस सप्ताह की झलक', ov_report_view:'पूरी साप्ताहिक रिपोर्ट देखें →',
    ci_title:'दैनिक चेक-इन', ci_mood_label:'अभी आपका मूड कैसा है? (0 = बहुत खराब, 10 = बहुत अच्छा)',
    ci_tags_label:'आज क्या आपको प्रभावित कर रहा है?', ci_note_label:'कुछ नोट करना चाहते हैं? (वैकल्पिक)', ci_submit:'चेक-इन सहेजें',
    di_title:'मेरी डायरी', di_sub:'स्वतंत्र रूप से लिखने के लिए एक निजी, एन्क्रिप्टेड जगह। इसे केवल आप पढ़ सकते हैं।',
    di_title_label:'शीर्षक (वैकल्पिक)', di_content_label:'आपके मन में क्या है?', di_save:'💾 प्रविष्टि सहेजें', di_new:'📝 नई प्रविष्टि', di_entries:'आपकी प्रविष्टियां',
    cd_title:'AI बदलाव डिटेक्टर', cd_sub:'आपके हाल के चेक-इन को आपकी बेसलाइन और पिछले सप्ताह से तुलना करता है।',
    wi_title:'व्हॉट-इफ डिस्ट्रेस सिमुलेटर', wi_sub:'एक सरल नमूना — स्लाइडर घुमाकर देखें कि कैसे बदलते हैं।',
    rg_title:'इमोशनल रिलेशनशिप ग्राफ', rg_sub:'अपने जीवन के लोगों को मैप करें।', rg_impact:'भावनात्मक प्रभाव', rg_add:'व्यक्ति जोड़ें',
    pd_title:'पैटर्न डिस्कवरी AI', pd_sub:'आपके चेक-इन डेटा पर आधारित विश्लेषण।',
    wr_title:'साप्ताहिक रिपोर्ट', wr_tags:'इस सप्ताह सबसे अधिक दर्ज', wr_insights:'जानकारियां', wr_download:'⬇️ रिपोर्ट डाउनलोड करें',
    aq_title:'एडेप्टिव AI प्रश्न जनरेटर', aq_restart:'पुनः आरंभ',
    ve_title:'वॉयस-आधारित भावना विश्लेषण', ve_sub:'कुछ सेकंड बोलें — MEDHASH आपके शब्दों में भावना का अनुमान लगाता है।', ve_start:'🎙️ सुनना शुरू करें',
    sc_title:'सेफ सर्कल', sc_sub:'विश्वसनीय लोग जिन्हें पैनिक बटन दबाने पर सूचित किया जाता है।', sc_add:'संपर्क जोड़ें',
    sl_title:'SOS लॉग', sl_sub:'MEDHASH द्वारा भेजे गए हर सिमुलेटेड अलर्ट का रिकॉर्ड।',
    sl_autoalert:'पैनिक बटन दबाने पर सेफ सर्कल को स्वचालित रूप से सूचित करें',
    ra_title:'ज़िम्मेदार AI और सुरक्षा',
    ra_1_h:'🤖 यह AI कैसे काम करता है', ra_1_p:'यहां हर AI सुविधा ब्राउज़र में चलने वाला नियम-आधारित सिमुलेशन है, कोई चिकित्सक निदान उपकरण नहीं, और कोई डेटा सर्वर पर नहीं जाता।',
    ra_2_h:'🔒 गोपनीयता और एन्क्रिप्शन', ra_2_p:'आपका डेटा आपके पासवर्ड से बनी कुंजी के साथ AES-GCM से एन्क्रिप्ट होता है। इसलिए "पासवर्ड भूल गए" से पासवर्ड रीसेट करने पर पुराना एन्क्रिप्टेड डेटा हमेशा के लिए मिट जाता है।',
    ra_3_h:'🚨 SOS और पैनिक बटन के बारे में', ra_3_p:'यह एक डेमो प्रोटोटाइप है। यदि साइट के मालिक ने एक वास्तविक ईमेल सेवा जोड़ी है, तो पैनिक बटन सेफ सर्कल को असली ईमेल भेज सकता है — अन्यथा यह केवल आपके डिवाइस पर लॉग होता है। आपातकाल में हमेशा स्थानीय आपातकालीन सेवा से सीधे संपर्क करें।',
    ra_4_h:'☎️ संकट संसाधन', ra_4_other:'अन्यत्र — कृपया अपने देश की हेल्पलाइन खोजें।',
    ra_5_h:'🌍 पहुंच और भाषा', ra_5_p:'इंटरफेस लेबल अंग्रेज़ी, हिंदी, स्पेनिश, तेलुगु, तमिल, कन्नड़, पंजाबी, बंगाली और भोजपुरी में उपलब्ध हैं।',
    footer_disclaimer:'MEDHASH एक प्रोटोटाइप है और लाइसेंसीकृत सेवा नहीं है। आपातकाल में तुरंत स्थानीय सेवाओं से संपर्क करें।',
    intro_ok:'ठीक है, जारी रखें',
    fp_assistant_title:'🌿 MEDHASH सहायक', fp_tab_chat:'चैट', fp_tab_breathe:'सांस', fp_tab_ground:'ग्राउंडिंग',
    fp_breathe_sub:'गोले को देखें।', fp_breathe_btn:'सांस व्यायाम शुरू करें',
    fp_ground_sub:'5-4-3-2-1 ग्राउंडिंग तकनीक', fp_ground_btn:'अगला कदम',
    fp_circle_title:'🛡️ सेफ सर्कल', fp_circle_sos:'🚨 SOS भेजें'
},
es: {
    nav_home:'Inicio', nav_responsible:'IA Responsable',
    hero_title:'No tienes que cargar con esto sola/o.',
    hero_tagline:'MEDHASH es un espacio privado, colorido y asistido por IA para entender tu mente, detectar cambios a tiempo y pedir ayuda rápido — pensado para quienes necesitan apoyo y para los consejeros que los acompañan.',
    hero_cta_victim:'Necesito apoyo', hero_cta_counselor:'Soy consejero/a',
    hero_note:'🔒 Funciona totalmente en tu navegador. Tus datos se cifran en este dispositivo.',
    features_title:'Todo dentro de MEDHASH',
    cta_band_title:'¿Listo para revisar cómo estás?', cta_band_btn:'Comenzar — es gratis',
    signin_tab:'Iniciar sesión', signup_tab:'Registrarse',
    role_victim:'🧑 Persona afectada', role_counselor:'🩺 Consejero/a',
    label_email:'Correo electrónico', label_password:'Contraseña', signin_btn:'Iniciar sesión',
    label_name:'Nombre a mostrar (puede ser anónimo)', label_confirm:'Confirmar contraseña',
    terms_note:'Entiendo que MEDHASH es un prototipo de apoyo y no reemplaza la atención profesional o de emergencia.',
    signup_btn:'Crear cuenta',
    baseline_title:'Definamos tu línea base de salud mental',
    baseline_sub:'Breve, privado, y almacenado cifrado solo en este dispositivo. Responde con honestidad.',
    tool_overview:'Resumen', tool_checkin:'Registro diario', tool_diary:'Mi diario', tool_detector:'Detector de cambios IA', tool_whatif:'Simulador "qué pasaría si"',
    tool_graph:'Gráfico de relaciones', tool_patterns:'Descubrimiento de patrones', tool_report:'Informe semanal', tool_adaptive:'Preguntas adaptativas', tool_voice:'Emoción por voz',
    tool_circle:'Círculo seguro', tool_sos:'Registro SOS',
    tool_wellness:'Evaluación de bienestar', tool_games:'Juegos mentales', gm_title:'🎮 Juegos mentales', gm_sub:'Ejercicios divertidos y coloridos para relajarte y enfocarte.',
    tool_professionals:'Buscar profesionales', tool_hospitals:'Hospitales cercanos',
    tool_calendar:'Calendario', tool_profile:'Perfil',
    ov_title:'Bienvenido/a de nuevo', ov_streak:'Racha de días 🔥', ov_baseline:'Puntaje base', ov_entries:'Registros guardados', ov_calendar:'Tu calendario de racha',
    ov_report:'Esta semana de un vistazo', ov_report_view:'Ver informe semanal completo →',
    ci_title:'Registro diario', ci_mood_label:'¿Cómo está tu ánimo ahora? (0 = muy bajo, 10 = genial)',
    ci_tags_label:'¿Qué te está afectando hoy?', ci_note_label:'¿Algo que quieras anotar? (opcional)', ci_submit:'Guardar registro',
    di_title:'Mi diario', di_sub:'Un espacio privado y cifrado para escribir libremente. Solo tú puedes leerlo.',
    di_title_label:'Título (opcional)', di_content_label:'¿Qué tienes en mente?', di_save:'💾 Guardar entrada', di_new:'📝 Nueva entrada', di_entries:'Tus entradas',
    cd_title:'Detector de cambios IA', cd_sub:'Compara tus registros recientes con tu base y la semana pasada.',
    wi_title:'Simulador de angustia "qué pasaría si"', wi_sub:'Un modelo ilustrativo simplificado — mueve los controles para explorar.',
    rg_title:'Gráfico de relaciones emocionales', rg_sub:'Mapea a las personas en tu vida y cómo te hacen sentir.', rg_impact:'Impacto emocional', rg_add:'Añadir persona',
    pd_title:'Descubrimiento de patrones IA', pd_sub:'Análisis basado en reglas sobre tus registros.',
    wr_title:'Informe semanal', wr_tags:'Más registrado esta semana', wr_insights:'Ideas', wr_download:'⬇️ Descargar informe',
    aq_title:'Generador adaptativo de preguntas IA', aq_restart:'Reiniciar',
    ve_title:'Análisis de emoción por voz', ve_sub:'Habla unos segundos — MEDHASH escucha localmente y estima la emoción en tus palabras.', ve_start:'🎙️ Empezar a escuchar',
    sc_title:'Círculo seguro', sc_sub:'Personas de confianza que serán alertadas si usas el botón de pánico.', sc_add:'Añadir contacto',
    sl_title:'Registro SOS', sl_sub:'Un registro local y cifrado de cada alerta simulada.',
    sl_autoalert:'Alertar automáticamente al Círculo seguro al usar el botón de pánico',
    ra_title:'IA Responsable y Seguridad',
    ra_1_h:'🤖 Cómo funciona la "IA" en este prototipo', ra_1_p:'Cada función de IA aquí es una simulación transparente basada en reglas que corre en tu navegador. No es una herramienta de diagnóstico clínico y no se envían datos a ningún servidor.',
    ra_2_h:'🔒 Privacidad y cifrado', ra_2_p:'Tus registros se cifran en el dispositivo (AES-GCM) con una clave derivada de tu contraseña antes de guardarse localmente. Por eso, usar "Olvidé mi contraseña" borra permanentemente esos datos cifrados antiguos.',
    ra_3_h:'🚨 Sobre el SOS y el botón de pánico', ra_3_p:'Este es un prototipo de demostración sin servidor. Si el propietario del sitio conectó un servicio de correo real, el botón de pánico puede enviar un correo genuino a los contactos del Círculo seguro; si no, solo queda registrado en tu dispositivo. En una emergencia real, contacta siempre a los servicios de emergencia locales.',
    ra_4_h:'☎️ Recursos de crisis', ra_4_other:'En otros países — busca la línea de crisis de tu país o contacta a los servicios de emergencia.',
    ra_5_h:'🌍 Accesibilidad e idioma', ra_5_p:'Las etiquetas de la interfaz están disponibles en inglés, hindi, español, telugu, tamil, canarés, panyabí, bengalí y bhoypurí. Las ideas generadas por IA se producen actualmente en inglés.',
    footer_disclaimer:'MEDHASH es un prototipo de portafolio/estudiante y no es un servicio médico o de crisis con licencia. Si estás en peligro, contacta a los servicios de emergencia de inmediato.',
    intro_ok:'Entendido, continuar',
    fp_assistant_title:'🌿 Asistente MEDHASH', fp_tab_chat:'Chat', fp_tab_breathe:'Respirar', fp_tab_ground:'Anclaje',
    fp_breathe_sub:'Sigue el círculo. Inhala mientras crece, exhala mientras se encoge.', fp_breathe_btn:'Iniciar ejercicio de respiración',
    fp_ground_sub:'Técnica de anclaje 5-4-3-2-1', fp_ground_btn:'Siguiente paso',
    fp_circle_title:'🛡️ Círculo seguro', fp_circle_sos:'🚨 Enviar SOS al Círculo seguro'
},
te: {
    nav_home:'హోమ్', nav_responsible:'బాధ్యతాయుత AI',
    hero_title:'దీన్ని మీరు ఒంటరిగా మోయాల్సిన అవసరం లేదు.',
    hero_tagline:'MEDHASH అనేది మీ మనసును అర్థం చేసుకోవడానికి, మార్పులను ముందుగానే గుర్తించడానికి మరియు వేగంగా సహాయం పొందడానికి ఒక ప్రైవేట్, రంగుల నిండిన, AI-సహాయక స్థలం — బాధితులకు మరియు వారికి తోడ్పడే కౌన్సెలర్లకు ఇద్దరికీ రూపొందించబడింది.',
    hero_cta_victim:'నాకు సహాయం కావాలి', hero_cta_counselor:'నేను కౌన్సెలర్‌ని',
    hero_note:'🔒 ఇది పూర్తిగా మీ బ్రౌజర్‌లో నడుస్తుంది. మీ ఎంట్రీలు ఈ పరికరంలో ఎన్‌క్రిప్ట్ చేయబడతాయి.',
    features_title:'MEDHASH లోని అన్ని ఫీచర్లు',
    cta_band_title:'మీ గురించి చెక్ చేసుకోవడానికి సిద్ధంగా ఉన్నారా?', cta_band_btn:'ప్రారంభించండి — ఇది ఉచితం',
    signin_tab:'సైన్ ఇన్', signup_tab:'సైన్ అప్',
    role_victim:'🧑 బాధితుడు / వ్యక్తి', role_counselor:'🩺 కౌన్సెలర్',
    label_email:'ఇమెయిల్', label_password:'పాస్‌వర్డ్', signin_btn:'సైన్ ఇన్',
    label_name:'పేరు (అనామకంగా కూడా ఉండవచ్చు)', label_confirm:'పాస్‌వర్డ్ నిర్ధారించండి',
    terms_note:'MEDHASH ఒక సపోర్ట్ ప్రోటోటైప్ అని, వృత్తిపరమైన లేదా అత్యవసర సంరక్షణకు ప్రత్యామ్నాయం కాదని నేను అర్థం చేసుకున్నాను.',
    signup_btn:'ఖాతా సృష్టించండి',
    baseline_title:'మీ మానసిక ఆరోగ్య బేస్‌లైన్‌ను సెట్ చేద్దాం',
    baseline_sub:'చిన్నది, ప్రైవేట్‌ది, మరియు ఈ పరికరంలో మాత్రమే ఎన్‌క్రిప్ట్ చేయబడి నిల్వ చేయబడుతుంది. నిజాయితీగా సమాధానం ఇవ్వండి.',
    tool_overview:'అవలోకనం', tool_checkin:'రోజువారీ చెక్-ఇన్', tool_diary:'నా డైరీ', tool_detector:'AI మార్పు డిటెక్టర్', tool_whatif:'వాట్-ఇఫ్ సిమ్యులేటర్',
    tool_graph:'రిలేషన్‌షిప్ గ్రాఫ్', tool_patterns:'పాటర్న్ డిస్కవరీ', tool_report:'వారపు నివేదిక', tool_adaptive:'అడాప్టివ్ ప్రశ్నలు', tool_voice:'వాయిస్ ఎమోషన్',
    tool_circle:'సేఫ్ సర్కిల్', tool_sos:'SOS లాగ్',
    tool_wellness:'వెల్‌నెస్ స్క్రీనింగ్', tool_games:'మైండ్ గేమ్స్', gm_title:'🎮 మైండ్ గేమ్స్', gm_sub:'రిలాక్స్ అవ్వడానికి, మళ్లీ ఫోకస్ చేసుకోవడానికి సరదా, రంగుల నిండిన వ్యాయామాలు.',
    tool_professionals:'నిపుణులను కనుగొనండి', tool_hospitals:'సమీప ఆసుపత్రులు',
    tool_calendar:'క్యాలెండర్', tool_profile:'ప్రొఫైల్',
    ov_title:'తిరిగి స్వాగతం', ov_streak:'రోజుల స్ట్రీక్ 🔥', ov_baseline:'బేస్‌లైన్ స్కోర్', ov_entries:'నమోదైన చెక్-ఇన్‌లు', ov_calendar:'మీ స్ట్రీక్ క్యాలెండర్',
    ov_report:'ఈ వారం ఒక్క చూపులో', ov_report_view:'పూర్తి వారపు నివేదిక చూడండి →',
    ci_title:'రోజువారీ చెక్-ఇన్', ci_mood_label:'ఇప్పుడు మీ మూడ్ ఎలా ఉంది? (0 = చాలా తక్కువ, 10 = అద్భుతం)',
    ci_tags_label:'ఈ రోజు మిమ్మల్ని ఏమి ప్రభావితం చేస్తోంది?', ci_note_label:'మీరు ఏదైనా నోట్ చేయాలనుకుంటున్నారా? (ఐచ్ఛికం)', ci_submit:'చెక్-ఇన్ సేవ్ చేయండి',
    di_title:'నా డైరీ', di_sub:'స్వేచ్ఛగా రాయడానికి ఒక ప్రైవేట్, ఎన్‌క్రిప్టెడ్ స్థలం. దీన్ని మీరు మాత్రమే చదవగలరు.',
    di_title_label:'శీర్షిక (ఐచ్ఛికం)', di_content_label:'మీ మనసులో ఏముంది?', di_save:'💾 ఎంట్రీ సేవ్ చేయండి', di_new:'📝 కొత్త ఎంట్రీ', di_entries:'మీ ఎంట్రీలు',
    cd_title:'AI మార్పు డిటెక్టర్', cd_sub:'మార్పులను ముందుగానే గుర్తించడానికి మీ ఇటీవలి చెక్-ఇన్‌లను మీ బేస్‌లైన్ మరియు గత వారంతో పోలుస్తుంది.',
    wi_title:'వాట్-ఇఫ్ డిస్ట్రెస్ సిమ్యులేటర్', wi_sub:'ఒక సరళీకృత నమూనా — జీవిత అంశాలు అంచనా వేసిన బాధను ఎలా మారుస్తాయో చూడటానికి స్లయిడర్‌లను కదిలించండి.',
    rg_title:'ఎమోషనల్ రిలేషన్‌షిప్ గ్రాఫ్', rg_sub:'మీ జీవితంలోని వ్యక్తులను, వారు మిమ్మల్ని ఎలా భావింపజేస్తారో మ్యాప్ చేయండి.', rg_impact:'భావోద్వేగ ప్రభావం', rg_add:'వ్యక్తిని జోడించండి',
    pd_title:'పాటర్న్ డిస్కవరీ AI', pd_sub:'మీ నమోదైన చెక్-ఇన్‌ల ఆధారంగా నియమ-ఆధారిత విశ్లేషణ.',
    wr_title:'వారపు నివేదిక', wr_tags:'ఈ వారం ఎక్కువగా నమోదైనవి', wr_insights:'అంతర్దృష్టులు', wr_download:'⬇️ నివేదిక డౌన్‌లోడ్ చేయండి',
    aq_title:'అడాప్టివ్ AI ప్రశ్న జనరేటర్', aq_restart:'పునఃప్రారంభించు',
    ve_title:'వాయిస్-ఆధారిత ఎమోషన్ విశ్లేషణ', ve_sub:'కొన్ని సెకన్లు మాట్లాడండి — MEDHASH మీ బ్రౌజర్‌లో స్థానికంగా వింటుంది మరియు మీ మాటల్లోని భావోద్వేగాన్ని అంచనా వేస్తుంది.', ve_start:'🎙️ వినడం ప్రారంభించండి',
    sc_title:'సేఫ్ సర్కిల్', sc_sub:'మీరు పానిక్ బటన్ ఉపయోగిస్తే అలర్ట్ అయ్యే విశ్వసనీయ వ్యక్తులు.', sc_add:'కాంటాక్ట్ జోడించండి',
    sl_title:'SOS లాగ్', sl_sub:'MEDHASH పంపినట్లు అనుకరించిన ప్రతి అలర్ట్ యొక్క స్థానిక, ఎన్‌క్రిప్టెడ్ రికార్డు.',
    sl_autoalert:'పానిక్ బటన్ నొక్కినప్పుడు సేఫ్ సర్కిల్‌కు స్వయంచాలకంగా అలర్ట్ చేయండి',
    ra_title:'బాధ్యతాయుత AI & భద్రత',
    ra_1_h:'🤖 ఈ ప్రోటోటైప్‌లో "AI" ఎలా పనిచేస్తుంది',
    ra_1_p:'ఇక్కడ AI-లేబుల్ చేయబడిన ప్రతి ఫీచర్ (చేంజ్ డిటెక్టర్, పాటర్న్ డిస్కవరీ, అడాప్టివ్ ప్రశ్నలు, వాట్-ఇఫ్ సిమ్యులేటర్, వాయిస్ ఎమోషన్) మీ బ్రౌజర్‌లో పూర్తిగా నడిచే పారదర్శక, నియమ-ఆధారిత సిమ్యులేషన్. ఇది ఏదీ క్లినికల్ డయాగ్నస్టిక్ టూల్ కాదు, మరియు ఏ డేటా కూడా ఏ సర్వర్‌కూ పంపబడదు.',
    ra_2_h:'🔒 గోప్యత & ఎన్‌క్రిప్షన్',
    ra_2_p:'మీ చెక్-ఇన్‌లు మరియు బేస్‌లైన్ మీ పాస్‌వర్డ్ నుండి తీసుకున్న కీతో పరికరంలోనే (AES-GCM ద్వారా) ఎన్‌క్రిప్ట్ చేయబడతాయి. అందువల్ల, "పాస్‌వర్డ్ మర్చిపోయారా" ఉపయోగించి పాస్‌వర్డ్‌ను రీసెట్ చేయడం వల్ల పాత ఎన్‌క్రిప్టెడ్ డేటా శాశ్వతంగా చెరిగిపోతుంది.',
    ra_3_h:'🚨 SOS & పానిక్ బటన్ గురించి',
    ra_3_p:'ఇది బ్యాక్‌ఎండ్ సర్వర్ లేని డెమో ప్రోటోటైప్. సైట్ యజమాని నిజమైన ఇమెయిల్ సేవను కనెక్ట్ చేసి ఉంటే, పానిక్ బటన్ సేఫ్ సర్కిల్ కాంటాక్ట్‌లకు నిజమైన ఇమెయిల్ పంపగలదు — లేకపోతే ఇది మీ పరికరంలో మాత్రమే లాగ్ చేయబడుతుంది. ఏ విధంగానైనా, ఇది పర్యవేక్షించబడే అత్యవసర లైన్ కాదు — నిజమైన అత్యవసర పరిస్థితిలో ఎల్లప్పుడూ స్థానిక అత్యవసర సేవలను నేరుగా సంప్రదించండి.',
    ra_4_h:'☎️ సంక్షోభ వనరులు', ra_4_other:'ఇతర ప్రాంతాల్లో — దయచేసి మీ దేశపు సంక్షోభ హెల్ప్‌లైన్‌ను వెతకండి, లేదా స్థానిక అత్యవసర సేవలను సంప్రదించండి.',
    ra_5_h:'🌍 అందుబాటు & భాష', ra_5_p:'ఇంటర్‌ఫేస్ లేబుల్‌లు ఇంగ్లీష్, హిందీ, స్పానిష్, తెలుగు, తమిళం, కన్నడ, పంజాబీ, బెంగాలీ మరియు భోజ్‌పురిలో అందుబాటులో ఉన్నాయి. AI-జనరేటెడ్ అంతర్దృష్టులు ప్రస్తుతం ఇంగ్లీష్‌లో మాత్రమే రూపొందించబడతాయి.',
    footer_disclaimer:'MEDHASH ఒక విద్యార్థి/పోర్ట్‌ఫోలియో ప్రోటోటైప్, ఇది లైసెన్స్ పొందిన వైద్య లేదా సంక్షోభ-ప్రతిస్పందన సేవ కాదు. మీరు ప్రమాదంలో ఉంటే, వెంటనే స్థానిక అత్యవసర సేవలను సంప్రదించండి.',
    intro_ok:'అర్థమైంది, కొనసాగించు',
    fp_assistant_title:'🌿 MEDHASH అసిస్టెంట్', fp_tab_chat:'చాట్', fp_tab_breathe:'శ్వాస', fp_tab_ground:'గ్రౌండింగ్',
    fp_breathe_sub:'వృత్తాన్ని అనుసరించండి. అది పెరుగుతున్నప్పుడు శ్వాస తీసుకోండి, తగ్గుతున్నప్పుడు వదలండి.', fp_breathe_btn:'శ్వాస వ్యాయామం ప్రారంభించండి',
    fp_ground_sub:'5-4-3-2-1 గ్రౌండింగ్ టెక్నిక్', fp_ground_btn:'తదుపరి దశ',
    fp_circle_title:'🛡️ సేఫ్ సర్కిల్', fp_circle_sos:'🚨 సేఫ్ సర్కిల్‌కు SOS పంపండి'
},
ta: {
    nav_home:'முகப்பு', nav_responsible:'பொறுப்பான AI',
    hero_title:'இதை நீங்கள் தனியாக சுமக்க வேண்டியதில்லை.',
    hero_tagline:'MEDHASH என்பது உங்கள் மனதைப் புரிந்துகொள்ளவும், மாற்றங்களை முன்கூட்டியே கண்டறியவும், விரைவாக உதவி பெறவும் உதவும் ஒரு தனிப்பட்ட, வண்ணமயமான, AI-ஆதரவு தளம் — பாதிக்கப்பட்டவர்களுக்கும் அவர்களை ஆதரிக்கும் ஆலோசகர்களுக்கும் வடிவமைக்கப்பட்டது.',
    hero_cta_victim:'எனக்கு உதவி தேவை', hero_cta_counselor:'நான் ஒரு ஆலோசகர்',
    hero_note:'🔒 இது முழுவதுமாக உங்கள் உலாவியில் இயங்குகிறது. உங்கள் பதிவுகள் இந்த சாதனத்தில் குறியாக்கம் செய்யப்படுகின்றன.',
    features_title:'MEDHASH-வில் உள்ள அனைத்தும்',
    cta_band_title:'உங்களை சரிபார்க்க தயாரா?', cta_band_btn:'தொடங்குங்கள் — இது இலவசம்',
    signin_tab:'உள்நுழைவு', signup_tab:'பதிவு செய்யவும்',
    role_victim:'🧑 பாதிக்கப்பட்டவர் / தனிநபர்', role_counselor:'🩺 ஆலோசகர்',
    label_email:'மின்னஞ்சல்', label_password:'கடவுச்சொல்', signin_btn:'உள்நுழைவு',
    label_name:'பெயர் (அநாமதேயமாகவும் இருக்கலாம்)', label_confirm:'கடவுச்சொல்லை உறுதிப்படுத்தவும்',
    terms_note:'MEDHASH ஒரு ஆதரவு முன்மாதிரி என்றும், தொழில்முறை அல்லது அவசர கவனிப்புக்கு மாற்றாக இல்லை என்றும் நான் புரிந்துகொள்கிறேன்.',
    signup_btn:'கணக்கை உருவாக்கவும்',
    baseline_title:'உங்கள் மனநல அடிப்படையை அமைப்போம்',
    baseline_sub:'சிறியது, தனிப்பட்டது, இந்த சாதனத்தில் மட்டுமே குறியாக்கம் செய்யப்பட்டு சேமிக்கப்படுகிறது. நேர்மையாக பதிலளிக்கவும்.',
    tool_overview:'மேலோட்டம்', tool_checkin:'தினசரி செக்-இன்', tool_diary:'எனது நாட்குறிப்பு', tool_detector:'AI மாற்ற கண்டறிதல்', tool_whatif:'என்ன-என்றால் சிமுலேட்டர்',
    tool_graph:'உறவு வரைபடம்', tool_patterns:'மாதிரி கண்டுபிடிப்பு', tool_report:'வாராந்திர அறிக்கை', tool_adaptive:'தகவமைப்பு கேள்விகள்', tool_voice:'குரல் உணர்ச்சி',
    tool_circle:'பாதுகாப்பு வட்டம்', tool_sos:'SOS பதிவு',
    tool_wellness:'நல்வாழ்வு பரிசோதனை', tool_games:'மனம் விளையாட்டுகள்', gm_title:'🎮 மனம் விளையாட்டுகள்', gm_sub:'ஓய்வெடுக்கவும் மீண்டும் கவனம் செலுத்தவும் உதவும் வேடிக்கையான, வண்ணமயமான பயிற்சிகள்.',
    tool_professionals:'நிபுணர்களைக் கண்டறியவும்', tool_hospitals:'அருகிலுள்ள மருத்துவமனைகள்',
    tool_calendar:'நாட்காட்டி', tool_profile:'சுயவிவரம்',
    ov_title:'மீண்டும் வரவேற்கிறோம்', ov_streak:'நாள் தொடர் 🔥', ov_baseline:'அடிப்படை மதிப்பெண்', ov_entries:'பதிவான செக்-இன்கள்', ov_calendar:'உங்கள் தொடர் நாட்காட்டி',
    ov_report:'இந்த வாரம் ஒரு பார்வையில்', ov_report_view:'முழு வாராந்திர அறிக்கையைப் பார்க்கவும் →',
    ci_title:'தினசரி செக்-இன்', ci_mood_label:'இப்போது உங்கள் மனநிலை எப்படி உள்ளது? (0 = மிகவும் குறைவு, 10 = அருமை)',
    ci_tags_label:'இன்று உங்களை என்ன பாதிக்கிறது?', ci_note_label:'ஏதேனும் குறிப்பிட விரும்புகிறீர்களா? (விருப்பத்திற்குரியது)', ci_submit:'செக்-இன் சேமிக்கவும்',
    di_title:'எனது நாட்குறிப்பு', di_sub:'சுதந்திரமாக எழுத ஒரு தனிப்பட்ட, குறியாக்கம் செய்யப்பட்ட இடம். இதை நீங்கள் மட்டுமே படிக்க முடியும்.',
    di_title_label:'தலைப்பு (விருப்பத்திற்குரியது)', di_content_label:'உங்கள் மனதில் என்ன உள்ளது?', di_save:'💾 பதிவை சேமிக்கவும்', di_new:'📝 புதிய பதிவு', di_entries:'உங்கள் பதிவுகள்',
    cd_title:'AI மாற்ற கண்டறிதல்', cd_sub:'மாற்றங்களை முன்கூட்டியே கண்டறிய உங்கள் சமீபத்திய செக்-இன்களை உங்கள் அடிப்படையுடனும் கடந்த வாரத்துடனும் ஒப்பிடுகிறது.',
    wi_title:'என்ன-என்றால் மன உளைச்சல் சிமுலேட்டர்', wi_sub:'ஒரு எளிமையான உதாரண மாதிரி — வாழ்க்கை காரணிகள் கணிக்கப்பட்ட மன உளைச்சலை எப்படி மாற்றும் என்பதைப் பார்க்க ஸ்லைடர்களை நகர்த்தவும்.',
    rg_title:'உணர்ச்சி உறவு வரைபடம்', rg_sub:'உங்கள் வாழ்க்கையில் உள்ளவர்களையும் அவர்கள் உங்களை எப்படி உணரவைக்கிறார்கள் என்பதையும் வரைபடமாக்குங்கள்.', rg_impact:'உணர்ச்சி தாக்கம்', rg_add:'நபரைச் சேர்க்கவும்',
    pd_title:'மாதிரி கண்டுபிடிப்பு AI', pd_sub:'உங்கள் பதிவான செக்-இன்களின் அடிப்படையிலான விதி-அடிப்படையிலான பகுப்பாய்வு.',
    wr_title:'வாராந்திர அறிக்கை', wr_tags:'இந்த வாரம் அதிகம் பதிவானவை', wr_insights:'உள்நோக்குகள்', wr_download:'⬇️ அறிக்கையைப் பதிவிறக்கவும்',
    aq_title:'தகவமைப்பு AI கேள்வி உருவாக்கி', aq_restart:'மீண்டும் தொடங்கு',
    ve_title:'குரல் அடிப்படையிலான உணர்ச்சி பகுப்பாய்வு', ve_sub:'சில விநாடிகள் பேசுங்கள் — MEDHASH உங்கள் உலாவியில் உள்ளூரில் கேட்டு உங்கள் வார்த்தைகளில் உள்ள உணர்ச்சியை மதிப்பிடுகிறது.', ve_start:'🎙️ கேட்கத் தொடங்கு',
    sc_title:'பாதுகாப்பு வட்டம்', sc_sub:'நீங்கள் பேனிக் பட்டனை பயன்படுத்தினால் எச்சரிக்கப்படும் நம்பகமான நபர்கள்.', sc_add:'தொடர்பைச் சேர்க்கவும்',
    sl_title:'SOS பதிவு', sl_sub:'MEDHASH அனுப்பியதாக பாவனை செய்த ஒவ்வொரு எச்சரிக்கையின் உள்ளூர், குறியாக்கம் செய்யப்பட்ட பதிவு.',
    sl_autoalert:'பேனிக் பட்டன் அழுத்தும்போது பாதுகாப்பு வட்டத்திற்கு தானாக எச்சரிக்கவும்',
    ra_title:'பொறுப்பான AI & பாதுகாப்பு',
    ra_1_h:'🤖 இந்த முன்மாதிரியில் "AI" எப்படி வேலை செய்கிறது',
    ra_1_p:'இங்குள்ள ஒவ்வொரு AI-குறியிடப்பட்ட அம்சமும் (மாற்ற கண்டறிதல், மாதிரி கண்டுபிடிப்பு, தகவமைப்பு கேள்விகள், என்ன-என்றால் சிமுலேட்டர், குரல் உணர்ச்சி) உங்கள் உலாவியில் முழுவதுமாக இயங்கும் வெளிப்படையான, விதி-அடிப்படையிலான உருவகப்படுத்துதல். இது எதுவும் மருத்துவ நோயறிதல் கருவி அல்ல, எந்த தரவும் எந்த சேவையகத்திற்கும் அனுப்பப்படுவதில்லை.',
    ra_2_h:'🔒 தனியுரிமை & குறியாக்கம்',
    ra_2_p:'உங்கள் செக்-இன்களும் அடிப்படையும் உங்கள் கடவுச்சொல்லிலிருந்து பெறப்பட்ட விசையுடன் சாதனத்திலேயே (AES-GCM மூலம்) குறியாக்கம் செய்யப்படுகின்றன. இதன் காரணமாக, "கடவுச்சொல்லை மறந்துவிட்டீர்களா" மூலம் கடவுச்சொல்லை மீட்டமைப்பது பழைய குறியாக்கம் செய்யப்பட்ட தரவை நிரந்தரமாக அழிக்கிறது.',
    ra_3_h:'🚨 SOS & பேனிக் பட்டன் பற்றி',
    ra_3_p:'இது பின்தள சேவையகம் இல்லாத ஒரு டெமோ முன்மாதிரி. தள உரிமையாளர் ஒரு உண்மையான மின்னஞ்சல் சேவையை இணைத்திருந்தால், பேனிக் பட்டன் பாதுகாப்பு வட்ட தொடர்புகளுக்கு உண்மையான மின்னஞ்சலை அனுப்ப முடியும் — இல்லையெனில் இது உங்கள் சாதனத்தில் மட்டும் பதிவு செய்யப்படும். எப்படியிருந்தாலும், இது கண்காணிக்கப்படும் அவசர வரி அல்ல — உண்மையான அவசரநிலையில், எப்போதும் உள்ளூர் அவசர சேவைகளை நேரடியாக தொடர்பு கொள்ளுங்கள்.',
    ra_4_h:'☎️ நெருக்கடி வளங்கள்', ra_4_other:'வேறு இடங்களில் — உங்கள் நாட்டின் நெருக்கடி உதவி எண்ணை தேடவும், அல்லது உள்ளூர் அவசர சேவைகளை தொடர்பு கொள்ளவும்.',
    ra_5_h:'🌍 அணுகல் & மொழி', ra_5_p:'இடைமுக லேபிள்கள் ஆங்கிலம், இந்தி, ஸ்பானிஷ், தெலுங்கு, தமிழ், கன்னடம், பஞ்சாபி, பெங்காலி மற்றும் போஜ்புரியில் கிடைக்கின்றன. AI-உருவாக்கிய உள்நோக்குகள் தற்போது ஆங்கிலத்தில் மட்டுமே தயாரிக்கப்படுகின்றன.',
    footer_disclaimer:'MEDHASH ஒரு மாணவர்/போர்ட்ஃபோலியோ முன்மாதிரி, இது உரிமம் பெற்ற மருத்துவ அல்லது நெருக்கடி-பதில் சேவை அல்ல. நீங்கள் ஆபத்தில் இருந்தால், உடனடியாக உள்ளூர் அவசர சேவைகளை தொடர்பு கொள்ளவும்.',
    intro_ok:'புரிந்தது, தொடரவும்',
    fp_assistant_title:'🌿 MEDHASH உதவியாளர்', fp_tab_chat:'அரட்டை', fp_tab_breathe:'சுவாசம்', fp_tab_ground:'கிரவுண்டிங்',
    fp_breathe_sub:'வட்டத்தைப் பின்பற்றவும். அது வளரும்போது சுவாசிக்கவும், சுருங்கும்போது வெளியேற்றவும்.', fp_breathe_btn:'சுவாச பயிற்சியைத் தொடங்கவும்',
    fp_ground_sub:'5-4-3-2-1 கிரவுண்டிங் நுட்பம்', fp_ground_btn:'அடுத்த படி',
    fp_circle_title:'🛡️ பாதுகாப்பு வட்டம்', fp_circle_sos:'🚨 பாதுகாப்பு வட்டத்திற்கு SOS அனுப்பவும்'
},
kn: {
    nav_home:'ಮುಖಪುಟ', nav_responsible:'ಜವಾಬ್ದಾರಿಯುತ AI',
    hero_title:'ಇದನ್ನು ನೀವು ಒಬ್ಬಂಟಿಯಾಗಿ ಹೊರಬೇಕಾಗಿಲ್ಲ.',
    hero_tagline:'MEDHASH ಎಂಬುದು ನಿಮ್ಮ ಮನಸ್ಸನ್ನು ಅರ್ಥಮಾಡಿಕೊಳ್ಳಲು, ಬದಲಾವಣೆಗಳನ್ನು ಮೊದಲೇ ಗುರುತಿಸಲು ಮತ್ತು ವೇಗವಾಗಿ ಸಹಾಯ ಪಡೆಯಲು ಒಂದು ಖಾಸಗಿ, ವರ್ಣಮಯ, AI-ಸಹಾಯದ ಸ್ಥಳ — ಸಂತ್ರಸ್ತರಿಗೆ ಮತ್ತು ಅವರನ್ನು ಬೆಂಬಲಿಸುವ ಸಲಹೆಗಾರರಿಗೆ ಇಬ್ಬರಿಗೂ ರೂಪಿಸಲಾಗಿದೆ.',
    hero_cta_victim:'ನನಗೆ ಸಹಾಯ ಬೇಕು', hero_cta_counselor:'ನಾನು ಒಬ್ಬ ಸಲಹೆಗಾರ',
    hero_note:'🔒 ಇದು ಸಂಪೂರ್ಣವಾಗಿ ನಿಮ್ಮ ಬ್ರೌಸರ್‌ನಲ್ಲಿ ಚಲಿಸುತ್ತದೆ. ನಿಮ್ಮ ನಮೂದುಗಳು ಈ ಸಾಧನದಲ್ಲಿ ಎನ್‌ಕ್ರಿಪ್ಟ್ ಆಗಿವೆ.',
    features_title:'MEDHASH ಒಳಗಿನ ಎಲ್ಲಾ ವೈಶಿಷ್ಟ್ಯಗಳು',
    cta_band_title:'ನಿಮ್ಮನ್ನು ಪರಿಶೀಲಿಸಲು ಸಿದ್ಧರಿದ್ದೀರಾ?', cta_band_btn:'ಪ್ರಾರಂಭಿಸಿ — ಇದು ಉಚಿತ',
    signin_tab:'ಸೈನ್ ಇನ್', signup_tab:'ಸೈನ್ ಅಪ್',
    role_victim:'🧑 ಸಂತ್ರಸ್ತ / ವ್ಯಕ್ತಿ', role_counselor:'🩺 ಸಲಹೆಗಾರ',
    label_email:'ಇಮೇಲ್', label_password:'ಪಾಸ್‌ವರ್ಡ್', signin_btn:'ಸೈನ್ ಇನ್',
    label_name:'ಹೆಸರು (ಅನಾಮಧೇಯವಾಗಿಯೂ ಇರಬಹುದು)', label_confirm:'ಪಾಸ್‌ವರ್ಡ್ ದೃಢೀಕರಿಸಿ',
    terms_note:'MEDHASH ಒಂದು ಬೆಂಬಲ ಮೂಲಮಾದರಿ ಎಂದು ಮತ್ತು ವೃತ್ತಿಪರ ಅಥವಾ ತುರ್ತು ಆರೈಕೆಗೆ ಬದಲಿ ಅಲ್ಲ ಎಂದು ನಾನು ಅರ್ಥಮಾಡಿಕೊಂಡಿದ್ದೇನೆ.',
    signup_btn:'ಖಾತೆ ರಚಿಸಿ',
    baseline_title:'ನಿಮ್ಮ ಮಾನಸಿಕ ಆರೋಗ್ಯ ಮೂಲಮಟ್ಟವನ್ನು ಹೊಂದಿಸೋಣ',
    baseline_sub:'ಚಿಕ್ಕದು, ಖಾಸಗಿ, ಮತ್ತು ಈ ಸಾಧನದಲ್ಲಿ ಮಾತ್ರ ಎನ್‌ಕ್ರಿಪ್ಟ್ ಆಗಿ ಸಂಗ್ರಹಿಸಲಾಗುತ್ತದೆ. ಪ್ರಾಮಾಣಿಕವಾಗಿ ಉತ್ತರಿಸಿ.',
    tool_overview:'ಅವಲೋಕನ', tool_checkin:'ದೈನಂದಿನ ಚೆಕ್-ಇನ್', tool_diary:'ನನ್ನ ಡೈರಿ', tool_detector:'AI ಬದಲಾವಣೆ ಪತ್ತೆಕಾರಕ', tool_whatif:'ವಾಟ್-ಇಫ್ ಸಿಮ್ಯುಲೇಟರ್',
    tool_graph:'ಸಂಬಂಧ ಗ್ರಾಫ್', tool_patterns:'ಮಾದರಿ ಅನ್ವೇಷಣೆ', tool_report:'ಸಾಪ್ತಾಹಿಕ ವರದಿ', tool_adaptive:'ಹೊಂದಾಣಿಕೆ ಪ್ರಶ್ನೆಗಳು', tool_voice:'ಧ್ವನಿ ಭಾವನೆ',
    tool_circle:'ಸೇಫ್ ಸರ್ಕಲ್', tool_sos:'SOS ಲಾಗ್',
    tool_wellness:'ಸ್ವಾಸ್ಥ್ಯ ಸ್ಕ್ರೀನಿಂಗ್', tool_games:'ಮೈಂಡ್ ಗೇಮ್ಸ್', gm_title:'🎮 ಮೈಂಡ್ ಗೇಮ್ಸ್', gm_sub:'ವಿಶ್ರಾಂತಿ ಪಡೆಯಲು ಮತ್ತು ಮರುಕೇಂದ್ರೀಕರಿಸಲು ಸಹಾಯ ಮಾಡುವ ವಿನೋದಭರಿತ, ವರ್ಣಮಯ ವ್ಯಾಯಾಮಗಳು.',
    tool_professionals:'ವೃತ್ತಿಪರರನ್ನು ಹುಡುಕಿ', tool_hospitals:'ಹತ್ತಿರದ ಆಸ್ಪತ್ರೆಗಳು',
    tool_calendar:'ಕ್ಯಾಲೆಂಡರ್', tool_profile:'ಪ್ರೊಫೈಲ್',
    ov_title:'ಮತ್ತೆ ಸ್ವಾಗತ', ov_streak:'ದಿನಗಳ ಸ್ಟ್ರೀಕ್ 🔥', ov_baseline:'ಮೂಲಮಟ್ಟ ಅಂಕ', ov_entries:'ದಾಖಲಾದ ಚೆಕ್-ಇನ್‌ಗಳು', ov_calendar:'ನಿಮ್ಮ ಸ್ಟ್ರೀಕ್ ಕ್ಯಾಲೆಂಡರ್',
    ov_report:'ಈ ವಾರ ಒಂದು ನೋಟದಲ್ಲಿ', ov_report_view:'ಪೂರ್ಣ ಸಾಪ್ತಾಹಿಕ ವರದಿ ವೀಕ್ಷಿಸಿ →',
    ci_title:'ದೈನಂದಿನ ಚೆಕ್-ಇನ್', ci_mood_label:'ಈಗ ನಿಮ್ಮ ಮನಸ್ಥಿತಿ ಹೇಗಿದೆ? (0 = ಬಹಳ ಕಡಿಮೆ, 10 = ಅದ್ಭುತ)',
    ci_tags_label:'ಇಂದು ನಿಮ್ಮ ಮೇಲೆ ಏನು ಪರಿಣಾಮ ಬೀರುತ್ತಿದೆ?', ci_note_label:'ನೀವು ಏನಾದರೂ ಗಮನಿಸಲು ಬಯಸುವಿರಾ? (ಐಚ್ಛಿಕ)', ci_submit:'ಚೆಕ್-ಇನ್ ಉಳಿಸಿ',
    di_title:'ನನ್ನ ಡೈರಿ', di_sub:'ಮುಕ್ತವಾಗಿ ಬರೆಯಲು ಒಂದು ಖಾಸಗಿ, ಎನ್‌ಕ್ರಿಪ್ಟ್ ಮಾಡಿದ ಸ್ಥಳ. ಇದನ್ನು ನೀವು ಮಾತ್ರ ಓದಬಹುದು.',
    di_title_label:'ಶೀರ್ಷಿಕೆ (ಐಚ್ಛಿಕ)', di_content_label:'ನಿಮ್ಮ ಮನಸ್ಸಿನಲ್ಲಿ ಏನಿದೆ?', di_save:'💾 ನಮೂದನ್ನು ಉಳಿಸಿ', di_new:'📝 ಹೊಸ ನಮೂದು', di_entries:'ನಿಮ್ಮ ನಮೂದುಗಳು',
    cd_title:'AI ಬದಲಾವಣೆ ಪತ್ತೆಕಾರಕ', cd_sub:'ಬದಲಾವಣೆಗಳನ್ನು ಮೊದಲೇ ಗುರುತಿಸಲು ನಿಮ್ಮ ಇತ್ತೀಚಿನ ಚೆಕ್-ಇನ್‌ಗಳನ್ನು ನಿಮ್ಮ ಮೂಲಮಟ್ಟ ಮತ್ತು ಕಳೆದ ವಾರದೊಂದಿಗೆ ಹೋಲಿಸುತ್ತದೆ.',
    wi_title:'ವಾಟ್-ಇಫ್ ಡಿಸ್ಟ್ರೆಸ್ ಸಿಮ್ಯುಲೇಟರ್', wi_sub:'ಸರಳೀಕೃತ ಉದಾಹರಣಾ ಮಾದರಿ — ಜೀವನದ ಅಂಶಗಳು ಅಂದಾಜಿಸಲಾದ ಸಂಕಟವನ್ನು ಹೇಗೆ ಬದಲಾಯಿಸಬಹುದು ಎಂದು ನೋಡಲು ಸ್ಲೈಡರ್‌ಗಳನ್ನು ಸರಿಸಿ.',
    rg_title:'ಭಾವನಾತ್ಮಕ ಸಂಬಂಧ ಗ್ರಾಫ್', rg_sub:'ನಿಮ್ಮ ಜೀವನದಲ್ಲಿರುವ ಜನರನ್ನು ಮತ್ತು ಅವರು ನಿಮಗೆ ಹೇಗೆ ಅನಿಸುತ್ತಾರೆ ಎಂಬುದನ್ನು ನಕ್ಷೆ ಮಾಡಿ.', rg_impact:'ಭಾವನಾತ್ಮಕ ಪರಿಣಾಮ', rg_add:'ವ್ಯಕ್ತಿಯನ್ನು ಸೇರಿಸಿ',
    pd_title:'ಮಾದರಿ ಅನ್ವೇಷಣೆ AI', pd_sub:'ನಿಮ್ಮ ದಾಖಲಾದ ಚೆಕ್-ಇನ್‌ಗಳ ಆಧಾರದ ಮೇಲೆ ನಿಯಮ-ಆಧಾರಿತ ವಿಶ್ಲೇಷಣೆ.',
    wr_title:'ಸಾಪ್ತಾಹಿಕ ವರದಿ', wr_tags:'ಈ ವಾರ ಹೆಚ್ಚು ದಾಖಲಾದವು', wr_insights:'ಒಳನೋಟಗಳು', wr_download:'⬇️ ವರದಿ ಡೌನ್‌ಲೋಡ್ ಮಾಡಿ',
    aq_title:'ಹೊಂದಾಣಿಕೆ AI ಪ್ರಶ್ನೆ ಜನರೇಟರ್', aq_restart:'ಮರುಪ್ರಾರಂಭಿಸಿ',
    ve_title:'ಧ್ವನಿ-ಆಧಾರಿತ ಭಾವನೆ ವಿಶ್ಲೇಷಣೆ', ve_sub:'ಕೆಲವು ಸೆಕೆಂಡುಗಳ ಕಾಲ ಮಾತನಾಡಿ — MEDHASH ನಿಮ್ಮ ಬ್ರೌಸರ್‌ನಲ್ಲಿ ಸ್ಥಳೀಯವಾಗಿ ಕೇಳುತ್ತದೆ ಮತ್ತು ನಿಮ್ಮ ಮಾತುಗಳಲ್ಲಿನ ಭಾವನೆಯನ್ನು ಅಂದಾಜಿಸುತ್ತದೆ.', ve_start:'🎙️ ಆಲಿಸಲು ಪ್ರಾರಂಭಿಸಿ',
    sc_title:'ಸೇಫ್ ಸರ್ಕಲ್', sc_sub:'ನೀವು ಪ್ಯಾನಿಕ್ ಬಟನ್ ಬಳಸಿದರೆ ಎಚ್ಚರಿಕೆ ಪಡೆಯುವ ವಿಶ್ವಾಸಾರ್ಹ ಜನರು.', sc_add:'ಸಂಪರ್ಕ ಸೇರಿಸಿ',
    sl_title:'SOS ಲಾಗ್', sl_sub:'MEDHASH ಕಳುಹಿಸಿದಂತೆ ಅನುಕರಿಸಿದ ಪ್ರತಿ ಎಚ್ಚರಿಕೆಯ ಸ್ಥಳೀಯ, ಎನ್‌ಕ್ರಿಪ್ಟ್ ಮಾಡಿದ ದಾಖಲೆ.',
    sl_autoalert:'ಪ್ಯಾನಿಕ್ ಬಟನ್ ಒತ್ತಿದಾಗ ಸೇಫ್ ಸರ್ಕಲ್‌ಗೆ ಸ್ವಯಂಚಾಲಿತವಾಗಿ ಎಚ್ಚರಿಸಿ',
    ra_title:'ಜವಾಬ್ದಾರಿಯುತ AI & ಸುರಕ್ಷತೆ',
    ra_1_h:'🤖 ಈ ಮೂಲಮಾದರಿಯಲ್ಲಿ "AI" ಹೇಗೆ ಕಾರ್ಯನಿರ್ವಹಿಸುತ್ತದೆ',
    ra_1_p:'ಇಲ್ಲಿನ ಪ್ರತಿಯೊಂದು AI-ಲೇಬಲ್ ಮಾಡಿದ ವೈಶಿಷ್ಟ್ಯವೂ (ಬದಲಾವಣೆ ಪತ್ತೆಕಾರಕ, ಮಾದರಿ ಅನ್ವೇಷಣೆ, ಹೊಂದಾಣಿಕೆ ಪ್ರಶ್ನೆಗಳು, ವಾಟ್-ಇಫ್ ಸಿಮ್ಯುಲೇಟರ್, ಧ್ವನಿ ಭಾವನೆ) ನಿಮ್ಮ ಬ್ರೌಸರ್‌ನಲ್ಲಿ ಸಂಪೂರ್ಣವಾಗಿ ಚಲಿಸುವ ಪಾರದರ್ಶಕ, ನಿಯಮ-ಆಧಾರಿತ ಸಿಮ್ಯುಲೇಶನ್ ಆಗಿದೆ. ಇದು ಯಾವುದೂ ಕ್ಲಿನಿಕಲ್ ರೋಗನಿರ್ಣಯ ಸಾಧನವಲ್ಲ, ಮತ್ತು ಯಾವುದೇ ಡೇಟಾ ಯಾವುದೇ ಸರ್ವರ್‌ಗೆ ಕಳುಹಿಸಲಾಗುವುದಿಲ್ಲ.',
    ra_2_h:'🔒 ಗೌಪ್ಯತೆ & ಎನ್‌ಕ್ರಿಪ್ಷನ್',
    ra_2_p:'ನಿಮ್ಮ ಚೆಕ್-ಇನ್‌ಗಳು ಮತ್ತು ಮೂಲಮಟ್ಟ ನಿಮ್ಮ ಪಾಸ್‌ವರ್ಡ್‌ನಿಂದ ಪಡೆದ ಕೀಲಿಯೊಂದಿಗೆ ಸಾಧನದಲ್ಲೇ (AES-GCM ಮೂಲಕ) ಎನ್‌ಕ್ರಿಪ್ಟ್ ಆಗಿವೆ. ಇದರಿಂದಾಗಿ, "ಪಾಸ್‌ವರ್ಡ್ ಮರೆತಿದ್ದೀರಾ" ಬಳಸಿ ಪಾಸ್‌ವರ್ಡ್ ಮರುಹೊಂದಿಸುವುದು ಹಳೆಯ ಎನ್‌ಕ್ರಿಪ್ಟ್ ಮಾಡಿದ ಡೇಟಾವನ್ನು ಶಾಶ್ವತವಾಗಿ ಅಳಿಸುತ್ತದೆ.',
    ra_3_h:'🚨 SOS & ಪ್ಯಾನಿಕ್ ಬಟನ್ ಬಗ್ಗೆ',
    ra_3_p:'ಇದು ಬ್ಯಾಕೆಂಡ್ ಸರ್ವರ್ ಇಲ್ಲದ ಡೆಮೊ ಮೂಲಮಾದರಿ. ಸೈಟ್ ಮಾಲೀಕರು ನಿಜವಾದ ಇಮೇಲ್ ಸೇವೆಯನ್ನು ಸಂಪರ್ಕಿಸಿದ್ದರೆ, ಪ್ಯಾನಿಕ್ ಬಟನ್ ಸೇಫ್ ಸರ್ಕಲ್ ಸಂಪರ್ಕಗಳಿಗೆ ನಿಜವಾದ ಇಮೇಲ್ ಕಳುಹಿಸಬಹುದು — ಇಲ್ಲದಿದ್ದರೆ ಇದು ನಿಮ್ಮ ಸಾಧನದಲ್ಲಿ ಮಾತ್ರ ದಾಖಲಾಗುತ್ತದೆ. ಹೇಗಿದ್ದರೂ, ಇದು ಮೇಲ್ವಿಚಾರಣೆ ಮಾಡಲಾದ ತುರ್ತು ಮಾರ್ಗವಲ್ಲ — ನಿಜವಾದ ತುರ್ತು ಪರಿಸ್ಥಿತಿಯಲ್ಲಿ, ಯಾವಾಗಲೂ ಸ್ಥಳೀಯ ತುರ್ತು ಸೇವೆಗಳನ್ನು ನೇರವಾಗಿ ಸಂಪರ್ಕಿಸಿ.',
    ra_4_h:'☎️ ಬಿಕ್ಕಟ್ಟು ಸಂಪನ್ಮೂಲಗಳು', ra_4_other:'ಬೇರೆಡೆ — ದಯವಿಟ್ಟು ನಿಮ್ಮ ದೇಶದ ಬಿಕ್ಕಟ್ಟು ಸಹಾಯವಾಣಿಯನ್ನು ಹುಡುಕಿ, ಅಥವಾ ಸ್ಥಳೀಯ ತುರ್ತು ಸೇವೆಗಳನ್ನು ಸಂಪರ್ಕಿಸಿ.',
    ra_5_h:'🌍 ಪ್ರವೇಶ & ಭಾಷೆ', ra_5_p:'ಇಂಟರ್ಫೇಸ್ ಲೇಬಲ್‌ಗಳು ಇಂಗ್ಲಿಷ್, ಹಿಂದಿ, ಸ್ಪ್ಯಾನಿಷ್, ತೆಲುಗು, ತಮಿಳು, ಕನ್ನಡ, ಪಂಜಾಬಿ, ಬಂಗಾಳಿ ಮತ್ತು ಭೋಜ್‌ಪುರಿಯಲ್ಲಿ ಲಭ್ಯವಿದೆ. AI-ರಚಿತ ಒಳನೋಟಗಳು ಪ್ರಸ್ತುತ ಇಂಗ್ಲಿಷ್‌ನಲ್ಲಿ ಮಾತ್ರ ಉತ್ಪಾದಿಸಲ್ಪಡುತ್ತವೆ.',
    footer_disclaimer:'MEDHASH ಒಂದು ವಿದ್ಯಾರ್ಥಿ/ಪೋರ್ಟ್‌ಫೋಲಿಯೊ ಮೂಲಮಾದರಿ, ಇದು ಪರವಾನಗಿ ಪಡೆದ ವೈದ್ಯಕೀಯ ಅಥವಾ ಬಿಕ್ಕಟ್ಟು-ಪ್ರತಿಕ್ರಿಯೆ ಸೇವೆಯಲ್ಲ. ನೀವು ಅಪಾಯದಲ್ಲಿದ್ದರೆ, ತಕ್ಷಣ ಸ್ಥಳೀಯ ತುರ್ತು ಸೇವೆಗಳನ್ನು ಸಂಪರ್ಕಿಸಿ.',
    intro_ok:'ಅರ್ಥವಾಯಿತು, ಮುಂದುವರಿಸಿ',
    fp_assistant_title:'🌿 MEDHASH ಸಹಾಯಕ', fp_tab_chat:'ಚಾಟ್', fp_tab_breathe:'ಉಸಿರಾಟ', fp_tab_ground:'ಗ್ರೌಂಡಿಂಗ್',
    fp_breathe_sub:'ವೃತ್ತವನ್ನು ಅನುಸರಿಸಿ. ಅದು ಬೆಳೆಯುತ್ತಿರುವಾಗ ಉಸಿರಾಡಿ, ಕುಗ್ಗುತ್ತಿರುವಾಗ ಬಿಡಿ.', fp_breathe_btn:'ಉಸಿರಾಟದ ವ್ಯಾಯಾಮ ಪ್ರಾರಂಭಿಸಿ',
    fp_ground_sub:'5-4-3-2-1 ಗ್ರೌಂಡಿಂಗ್ ತಂತ್ರ', fp_ground_btn:'ಮುಂದಿನ ಹಂತ',
    fp_circle_title:'🛡️ ಸೇಫ್ ಸರ್ಕಲ್', fp_circle_sos:'🚨 ಸೇಫ್ ಸರ್ಕಲ್‌ಗೆ SOS ಕಳುಹಿಸಿ'
},
pa: {
    nav_home:'ਹੋਮ', nav_responsible:'ਜ਼ਿੰਮੇਵਾਰ AI',
    hero_title:'ਇਸਨੂੰ ਤੁਹਾਨੂੰ ਇਕੱਲੇ ਨਹੀਂ ਝੱਲਣਾ ਪਵੇਗਾ।',
    hero_tagline:"MEDHASH ਇੱਕ ਨਿੱਜੀ, ਰੰਗੀਨ, AI-ਸਹਾਇਤਾ ਵਾਲੀ ਥਾਂ ਹੈ ਜੋ ਤੁਹਾਡੇ ਮਨ ਨੂੰ ਸਮਝਣ, ਤਬਦੀਲੀ ਜਲਦੀ ਪਛਾਣਨ ਅਤੇ ਤੇਜ਼ੀ ਨਾਲ ਮਦਦ ਲੱਭਣ ਵਿੱਚ ਮਦਦ ਕਰਦੀ ਹੈ — ਪੀੜਤਾਂ ਅਤੇ ਉਹਨਾਂ ਦੀ ਮਦਦ ਕਰਨ ਵਾਲੇ ਸਲਾਹਕਾਰਾਂ ਦੋਵਾਂ ਲਈ ਬਣਾਈ ਗਈ।",
    hero_cta_victim:'ਮੈਨੂੰ ਮਦਦ ਚਾਹੀਦੀ ਹੈ', hero_cta_counselor:'ਮੈਂ ਇੱਕ ਸਲਾਹਕਾਰ ਹਾਂ',
    hero_note:"🔒 ਇਹ ਪੂਰੀ ਤਰ੍ਹਾਂ ਤੁਹਾਡੇ ਬ੍ਰਾਊਜ਼ਰ ਵਿੱਚ ਚੱਲਦਾ ਹੈ। ਤੁਹਾਡੀਆਂ ਐਂਟਰੀਆਂ ਇਸ ਡਿਵਾਈਸ 'ਤੇ ਐਨਕ੍ਰਿਪਟ ਕੀਤੀਆਂ ਜਾਂਦੀਆਂ ਹਨ।",
    features_title:'MEDHASH ਦੇ ਅੰਦਰ ਸਭ ਕੁਝ',
    cta_band_title:'ਆਪਣੇ ਆਪ ਨੂੰ ਚੈੱਕ ਕਰਨ ਲਈ ਤਿਆਰ ਹੋ?', cta_band_btn:'ਸ਼ੁਰੂ ਕਰੋ — ਇਹ ਮੁਫ਼ਤ ਹੈ',
    signin_tab:'ਸਾਈਨ ਇਨ', signup_tab:'ਸਾਈਨ ਅੱਪ',
    role_victim:'🧑 ਪੀੜਤ / ਵਿਅਕਤੀ', role_counselor:'🩺 ਸਲਾਹਕਾਰ',
    label_email:'ਈਮੇਲ', label_password:'ਪਾਸਵਰਡ', signin_btn:'ਸਾਈਨ ਇਨ',
    label_name:'ਨਾਮ (ਗੁਮਨਾਮ ਵੀ ਹੋ ਸਕਦਾ ਹੈ)', label_confirm:'ਪਾਸਵਰਡ ਦੀ ਪੁਸ਼ਟੀ ਕਰੋ',
    terms_note:'ਮੈਂ ਸਮਝਦਾ/ਸਮਝਦੀ ਹਾਂ ਕਿ MEDHASH ਇੱਕ ਸਹਾਇਤਾ ਪ੍ਰੋਟੋਟਾਈਪ ਹੈ ਅਤੇ ਪੇਸ਼ੇਵਰ ਜਾਂ ਐਮਰਜੈਂਸੀ ਦੇਖਭਾਲ ਦਾ ਬਦਲ ਨਹੀਂ ਹੈ।',
    signup_btn:'ਖਾਤਾ ਬਣਾਓ',
    baseline_title:'ਆਓ ਤੁਹਾਡਾ ਮਾਨਸਿਕ ਸਿਹਤ ਬੇਸਲਾਈਨ ਸੈੱਟ ਕਰੀਏ',
    baseline_sub:"ਛੋਟਾ, ਨਿੱਜੀ, ਅਤੇ ਸਿਰਫ਼ ਇਸ ਡਿਵਾਈਸ 'ਤੇ ਐਨਕ੍ਰਿਪਟ ਕਰਕੇ ਸਟੋਰ ਕੀਤਾ ਜਾਂਦਾ ਹੈ। ਇਮਾਨਦਾਰੀ ਨਾਲ ਜਵਾਬ ਦਿਓ।",
    tool_overview:'ਸੰਖੇਪ ਜਾਣਕਾਰੀ', tool_checkin:'ਰੋਜ਼ਾਨਾ ਚੈੱਕ-ਇਨ', tool_diary:'ਮੇਰੀ ਡਾਇਰੀ', tool_detector:'AI ਬਦਲਾਅ ਖੋਜੀ', tool_whatif:'ਵਟ-ਇਫ ਸਿਮੂਲੇਟਰ',
    tool_graph:'ਰਿਸ਼ਤਾ ਗ੍ਰਾਫ', tool_patterns:'ਪੈਟਰਨ ਖੋਜ', tool_report:'ਹਫ਼ਤਾਵਾਰੀ ਰਿਪੋਰਟ', tool_adaptive:'ਅਨੁਕੂਲ ਸਵਾਲ', tool_voice:'ਵੌਇਸ ਭਾਵਨਾ',
    tool_circle:'ਸੇਫ ਸਰਕਲ', tool_sos:'SOS ਲੌਗ',
    tool_wellness:'ਵੈਲਨੈੱਸ ਸਕ੍ਰੀਨਿੰਗ', tool_games:'ਮਾਈਂਡ ਗੇਮਸ', gm_title:'🎮 ਮਾਈਂਡ ਗੇਮਸ', gm_sub:'ਆਰਾਮ ਕਰਨ ਅਤੇ ਮੁੜ ਧਿਆਨ ਕੇਂਦਰਿਤ ਕਰਨ ਵਿੱਚ ਮਦਦ ਕਰਨ ਵਾਲੀਆਂ ਮਜ਼ੇਦਾਰ, ਰੰਗੀਨ ਕਸਰਤਾਂ।',
    tool_professionals:'ਮਾਹਿਰ ਲੱਭੋ', tool_hospitals:'ਨੇੜਲੇ ਹਸਪਤਾਲ',
    tool_calendar:'ਕੈਲੰਡਰ', tool_profile:'ਪ੍ਰੋਫਾਈਲ',
    ov_title:'ਵਾਪਸ ਸੁਆਗਤ ਹੈ', ov_streak:'ਦਿਨਾਂ ਦੀ ਸਟ੍ਰੀਕ 🔥', ov_baseline:'ਬੇਸਲਾਈਨ ਸਕੋਰ', ov_entries:'ਦਰਜ ਚੈੱਕ-ਇਨ', ov_calendar:'ਤੁਹਾਡਾ ਸਟ੍ਰੀਕ ਕੈਲੰਡਰ',
    ov_report:'ਇਸ ਹਫ਼ਤੇ ਇੱਕ ਨਜ਼ਰ ਵਿੱਚ', ov_report_view:'ਪੂਰੀ ਹਫ਼ਤਾਵਾਰੀ ਰਿਪੋਰਟ ਵੇਖੋ →',
    ci_title:'ਰੋਜ਼ਾਨਾ ਚੈੱਕ-ਇਨ', ci_mood_label:'ਹੁਣ ਤੁਹਾਡਾ ਮੂਡ ਕਿਵੇਂ ਹੈ? (0 = ਬਹੁਤ ਘੱਟ, 10 = ਬਹੁਤ ਵਧੀਆ)',
    ci_tags_label:'ਅੱਜ ਤੁਹਾਨੂੰ ਕੀ ਪ੍ਰਭਾਵਿਤ ਕਰ ਰਿਹਾ ਹੈ?', ci_note_label:'ਕੀ ਤੁਸੀਂ ਕੁਝ ਨੋਟ ਕਰਨਾ ਚਾਹੁੰਦੇ ਹੋ? (ਵਿਕਲਪਿਕ)', ci_submit:'ਚੈੱਕ-ਇਨ ਸੇਵ ਕਰੋ',
    di_title:'ਮੇਰੀ ਡਾਇਰੀ', di_sub:'ਖੁੱਲ੍ਹ ਕੇ ਲਿਖਣ ਲਈ ਇੱਕ ਨਿੱਜੀ, ਐਨਕ੍ਰਿਪਟਡ ਥਾਂ। ਇਸਨੂੰ ਸਿਰਫ਼ ਤੁਸੀਂ ਹੀ ਪੜ੍ਹ ਸਕਦੇ ਹੋ।',
    di_title_label:'ਸਿਰਲੇਖ (ਵਿਕਲਪਿਕ)', di_content_label:'ਤੁਹਾਡੇ ਮਨ ਵਿੱਚ ਕੀ ਹੈ?', di_save:'💾 ਐਂਟਰੀ ਸੇਵ ਕਰੋ', di_new:'📝 ਨਵੀਂ ਐਂਟਰੀ', di_entries:'ਤੁਹਾਡੀਆਂ ਐਂਟਰੀਆਂ',
    cd_title:'AI ਬਦਲਾਅ ਖੋਜੀ', cd_sub:'ਤਬਦੀਲੀਆਂ ਜਲਦੀ ਫੜਨ ਲਈ ਤੁਹਾਡੇ ਹਾਲੀਆ ਚੈੱਕ-ਇਨਾਂ ਦੀ ਤੁਹਾਡੇ ਬੇਸਲਾਈਨ ਅਤੇ ਪਿਛਲੇ ਹਫ਼ਤੇ ਨਾਲ ਤੁਲਨਾ ਕਰਦਾ ਹੈ।',
    wi_title:'ਵਟ-ਇਫ ਡਿਸਟ੍ਰੈੱਸ ਸਿਮੂਲੇਟਰ', wi_sub:'ਇੱਕ ਸਰਲ ਉਦਾਹਰਣ ਮਾਡਲ — ਇਹ ਵੇਖਣ ਲਈ ਸਲਾਈਡਰ ਹਿਲਾਓ ਕਿ ਜ਼ਿੰਦਗੀ ਦੇ ਕਾਰਕ ਅੰਦਾਜ਼ਨ ਪਰੇਸ਼ਾਨੀ ਨੂੰ ਕਿਵੇਂ ਬਦਲ ਸਕਦੇ ਹਨ।',
    rg_title:'ਭਾਵਨਾਤਮਕ ਰਿਸ਼ਤਾ ਗ੍ਰਾਫ', rg_sub:"ਆਪਣੀ ਜ਼ਿੰਦਗੀ ਦੇ ਲੋਕਾਂ ਅਤੇ ਉਹ ਤੁਹਾਨੂੰ ਕਿਵੇਂ ਮਹਿਸੂਸ ਕਰਾਉਂਦੇ ਹਨ, ਨੂੰ ਨਕਸ਼ੇ 'ਤੇ ਦਿਖਾਓ।", rg_impact:'ਭਾਵਨਾਤਮਕ ਪ੍ਰਭਾਵ', rg_add:'ਵਿਅਕਤੀ ਸ਼ਾਮਲ ਕਰੋ',
    pd_title:'ਪੈਟਰਨ ਖੋਜ AI', pd_sub:"ਤੁਹਾਡੇ ਦਰਜ ਚੈੱਕ-ਇਨਾਂ 'ਤੇ ਆਧਾਰਿਤ ਨਿਯਮ-ਆਧਾਰਿਤ ਵਿਸ਼ਲੇਸ਼ਣ।",
    wr_title:'ਹਫ਼ਤਾਵਾਰੀ ਰਿਪੋਰਟ', wr_tags:'ਇਸ ਹਫ਼ਤੇ ਸਭ ਤੋਂ ਵੱਧ ਦਰਜ', wr_insights:'ਸੂਝ', wr_download:'⬇️ ਰਿਪੋਰਟ ਡਾਊਨਲੋਡ ਕਰੋ',
    aq_title:'ਅਨੁਕੂਲ AI ਸਵਾਲ ਜਨਰੇਟਰ', aq_restart:'ਮੁੜ ਸ਼ੁਰੂ ਕਰੋ',
    ve_title:'ਵੌਇਸ-ਆਧਾਰਿਤ ਭਾਵਨਾ ਵਿਸ਼ਲੇਸ਼ਣ', ve_sub:"ਕੁਝ ਸਕਿੰਟ ਬੋਲੋ — MEDHASH ਤੁਹਾਡੇ ਬ੍ਰਾਊਜ਼ਰ ਵਿੱਚ ਸਥਾਨਕ ਤੌਰ 'ਤੇ ਸੁਣਦਾ ਹੈ ਅਤੇ ਤੁਹਾਡੇ ਸ਼ਬਦਾਂ ਵਿੱਚ ਭਾਵਨਾ ਦਾ ਅੰਦਾਜ਼ਾ ਲਗਾਉਂਦਾ ਹੈ।", ve_start:'🎙️ ਸੁਣਨਾ ਸ਼ੁਰੂ ਕਰੋ',
    sc_title:'ਸੇਫ ਸਰਕਲ', sc_sub:"ਭਰੋਸੇਯੋਗ ਲੋਕ ਜੋ ਤੁਹਾਡੇ ਪੈਨਿਕ ਬਟਨ ਵਰਤਣ 'ਤੇ ਸੁਚੇਤ ਹੋ ਜਾਂਦੇ ਹਨ।", sc_add:'ਸੰਪਰਕ ਸ਼ਾਮਲ ਕਰੋ',
    sl_title:'SOS ਲੌਗ', sl_sub:'MEDHASH ਦੁਆਰਾ ਭੇਜੇ ਗਏ ਹਰ ਨਕਲੀ ਅਲਰਟ ਦਾ ਸਥਾਨਕ, ਐਨਕ੍ਰਿਪਟਡ ਰਿਕਾਰਡ।',
    sl_autoalert:"ਪੈਨਿਕ ਬਟਨ ਦਬਾਉਣ 'ਤੇ ਸੇਫ ਸਰਕਲ ਨੂੰ ਆਪਣੇ ਆਪ ਸੁਚੇਤ ਕਰੋ",
    ra_title:'ਜ਼ਿੰਮੇਵਾਰ AI & ਸੁਰੱਖਿਆ',
    ra_1_h:'🤖 ਇਸ ਪ੍ਰੋਟੋਟਾਈਪ ਵਿੱਚ "AI" ਕਿਵੇਂ ਕੰਮ ਕਰਦਾ ਹੈ',
    ra_1_p:'ਇੱਥੇ ਹਰ AI-ਲੇਬਲ ਵਾਲੀ ਵਿਸ਼ੇਸ਼ਤਾ (ਬਦਲਾਅ ਖੋਜੀ, ਪੈਟਰਨ ਖੋਜ, ਅਨੁਕੂਲ ਸਵਾਲ, ਵਟ-ਇਫ ਸਿਮੂਲੇਟਰ, ਵੌਇਸ ਭਾਵਨਾ) ਇੱਕ ਪਾਰਦਰਸ਼ੀ, ਨਿਯਮ-ਆਧਾਰਿਤ ਸਿਮੂਲੇਸ਼ਨ ਹੈ ਜੋ ਪੂਰੀ ਤਰ੍ਹਾਂ ਤੁਹਾਡੇ ਬ੍ਰਾਊਜ਼ਰ ਵਿੱਚ ਚੱਲਦੀ ਹੈ। ਕੁਝ ਵੀ ਕਲੀਨਿਕਲ ਨਿਦਾਨ ਸਾਧਨ ਨਹੀਂ ਹੈ, ਅਤੇ ਕੋਈ ਵੀ ਡਾਟਾ ਕਿਸੇ ਸਰਵਰ ਨੂੰ ਨਹੀਂ ਭੇਜਿਆ ਜਾਂਦਾ।',
    ra_2_h:'🔒 ਪਰਦੇਦਾਰੀ & ਐਨਕ੍ਰਿਪਸ਼ਨ',
    ra_2_p:'ਤੁਹਾਡੇ ਚੈੱਕ-ਇਨ ਅਤੇ ਬੇਸਲਾਈਨ ਤੁਹਾਡੇ ਪਾਸਵਰਡ ਤੋਂ ਬਣੀ ਕੁੰਜੀ ਨਾਲ ਡਿਵਾਈਸ \'ਤੇ ਹੀ (AES-GCM ਰਾਹੀਂ) ਐਨਕ੍ਰਿਪਟ ਕੀਤੇ ਜਾਂਦੇ ਹਨ। ਇਸ ਕਰਕੇ, "ਪਾਸਵਰਡ ਭੁੱਲ ਗਏ" ਵਰਤ ਕੇ ਪਾਸਵਰਡ ਰੀਸੈੱਟ ਕਰਨ ਨਾਲ ਪੁਰਾਣਾ ਐਨਕ੍ਰਿਪਟਡ ਡਾਟਾ ਹਮੇਸ਼ਾ ਲਈ ਮਿਟ ਜਾਂਦਾ ਹੈ।',
    ra_3_h:'🚨 SOS & ਪੈਨਿਕ ਬਟਨ ਬਾਰੇ',
    ra_3_p:"ਇਹ ਬਿਨਾਂ ਬੈਕਐਂਡ ਸਰਵਰ ਵਾਲਾ ਇੱਕ ਡੈਮੋ ਪ੍ਰੋਟੋਟਾਈਪ ਹੈ। ਜੇ ਸਾਈਟ ਮਾਲਕ ਨੇ ਅਸਲੀ ਈਮੇਲ ਸੇਵਾ ਜੋੜੀ ਹੋਵੇ, ਤਾਂ ਪੈਨਿਕ ਬਟਨ ਸੇਫ ਸਰਕਲ ਸੰਪਰਕਾਂ ਨੂੰ ਅਸਲੀ ਈਮੇਲ ਭੇਜ ਸਕਦਾ ਹੈ — ਨਹੀਂ ਤਾਂ ਇਹ ਸਿਰਫ਼ ਤੁਹਾਡੀ ਡਿਵਾਈਸ 'ਤੇ ਲੌਗ ਹੁੰਦਾ ਹੈ। ਕਿਸੇ ਵੀ ਹਾਲਤ ਵਿੱਚ, ਇਹ ਨਿਗਰਾਨੀ ਵਾਲੀ ਐਮਰਜੈਂਸੀ ਲਾਈਨ ਨਹੀਂ ਹੈ — ਅਸਲ ਐਮਰਜੈਂਸੀ ਵਿੱਚ, ਹਮੇਸ਼ਾ ਸਿੱਧੇ ਸਥਾਨਕ ਐਮਰਜੈਂਸੀ ਸੇਵਾਵਾਂ ਨਾਲ ਸੰਪਰਕ ਕਰੋ।",
    ra_4_h:'☎️ ਸੰਕਟ ਸਰੋਤ', ra_4_other:'ਹੋਰ ਕਿਤੇ — ਕਿਰਪਾ ਕਰਕੇ ਆਪਣੇ ਦੇਸ਼ ਦੀ ਸੰਕਟ ਹੈਲਪਲਾਈਨ ਖੋਜੋ, ਜਾਂ ਸਥਾਨਕ ਐਮਰਜੈਂਸੀ ਸੇਵਾਵਾਂ ਨਾਲ ਸੰਪਰਕ ਕਰੋ।',
    ra_5_h:'🌍 ਪਹੁੰਚ & ਭਾਸ਼ਾ', ra_5_p:'ਇੰਟਰਫੇਸ ਲੇਬਲ ਅੰਗਰੇਜ਼ੀ, ਹਿੰਦੀ, ਸਪੈਨਿਸ਼, ਤੇਲਗੂ, ਤਮਿਲ, ਕੰਨੜ, ਪੰਜਾਬੀ, ਬੰਗਾਲੀ ਅਤੇ ਭੋਜਪੁਰੀ ਵਿੱਚ ਉਪਲਬਧ ਹਨ। AI-ਤਿਆਰ ਸੂਝਾਂ ਇਸ ਵੇਲੇ ਸਿਰਫ਼ ਅੰਗਰੇਜ਼ੀ ਵਿੱਚ ਤਿਆਰ ਕੀਤੀਆਂ ਜਾਂਦੀਆਂ ਹਨ।',
    footer_disclaimer:'MEDHASH ਇੱਕ ਵਿਦਿਆਰਥੀ/ਪੋਰਟਫੋਲੀਓ ਪ੍ਰੋਟੋਟਾਈਪ ਹੈ ਅਤੇ ਇੱਕ ਲਾਇਸੰਸਸ਼ੁਦਾ ਮੈਡੀਕਲ ਜਾਂ ਸੰਕਟ-ਪ੍ਰਤੀਕਿਰਿਆ ਸੇਵਾ ਨਹੀਂ ਹੈ। ਜੇ ਤੁਸੀਂ ਖ਼ਤਰੇ ਵਿੱਚ ਹੋ, ਤਾਂ ਤੁਰੰਤ ਸਥਾਨਕ ਐਮਰਜੈਂਸੀ ਸੇਵਾਵਾਂ ਨਾਲ ਸੰਪਰਕ ਕਰੋ।',
    intro_ok:'ਸਮਝ ਗਿਆ, ਜਾਰੀ ਰੱਖੋ',
    fp_assistant_title:'🌿 MEDHASH ਸਹਾਇਕ', fp_tab_chat:'ਚੈਟ', fp_tab_breathe:'ਸਾਹ', fp_tab_ground:'ਗਰਾਊਂਡਿੰਗ',
    fp_breathe_sub:'ਚੱਕਰ ਦੀ ਪਾਲਣਾ ਕਰੋ। ਜਦੋਂ ਇਹ ਵਧੇ ਤਾਂ ਸਾਹ ਲਓ, ਜਦੋਂ ਸੁੰਗੜੇ ਤਾਂ ਛੱਡੋ।', fp_breathe_btn:'ਸਾਹ ਲੈਣ ਦੀ ਕਸਰਤ ਸ਼ੁਰੂ ਕਰੋ',
    fp_ground_sub:'5-4-3-2-1 ਗਰਾਊਂਡਿੰਗ ਤਕਨੀਕ', fp_ground_btn:'ਅਗਲਾ ਕਦਮ',
    fp_circle_title:'🛡️ ਸੇਫ ਸਰਕਲ', fp_circle_sos:'🚨 ਸੇਫ ਸਰਕਲ ਨੂੰ SOS ਭੇਜੋ'
},
bn: {
    nav_home:'হোম', nav_responsible:'দায়িত্বশীল AI',
    hero_title:'এটা আপনাকে একা বহন করতে হবে না।',
    hero_tagline:'MEDHASH একটি ব্যক্তিগত, রঙিন, AI-সহায়ক জায়গা যা আপনার মন বুঝতে, পরিবর্তন আগে থেকে চিহ্নিত করতে এবং দ্রুত সাহায্য পেতে সাহায্য করে — ভুক্তভোগী এবং তাদের সমর্থনকারী কাউন্সেলর উভয়ের জন্য তৈরি।',
    hero_cta_victim:'আমার সাহায্য দরকার', hero_cta_counselor:'আমি একজন কাউন্সেলর',
    hero_note:'🔒 এটি সম্পূর্ণভাবে আপনার ব্রাউজারে চলে। আপনার এন্ট্রিগুলো এই ডিভাইসে এনক্রিপ্ট করা থাকে।',
    features_title:'MEDHASH-এর ভেতরের সবকিছু',
    cta_band_title:'নিজেকে চেক করতে প্রস্তুত?', cta_band_btn:'শুরু করুন — এটি বিনামূল্যে',
    signin_tab:'সাইন ইন', signup_tab:'সাইন আপ',
    role_victim:'🧑 ভুক্তভোগী / ব্যক্তি', role_counselor:'🩺 কাউন্সেলর',
    label_email:'ইমেইল', label_password:'পাসওয়ার্ড', signin_btn:'সাইন ইন',
    label_name:'নাম (বেনামীও হতে পারে)', label_confirm:'পাসওয়ার্ড নিশ্চিত করুন',
    terms_note:'আমি বুঝি যে MEDHASH একটি সহায়তা প্রোটোটাইপ এবং পেশাদার বা জরুরি যত্নের বিকল্প নয়।',
    signup_btn:'অ্যাকাউন্ট তৈরি করুন',
    baseline_title:'আসুন আপনার মানসিক স্বাস্থ্যের বেসলাইন নির্ধারণ করি',
    baseline_sub:'সংক্ষিপ্ত, ব্যক্তিগত, এবং শুধুমাত্র এই ডিভাইসে এনক্রিপ্ট করে সংরক্ষিত। সততার সাথে উত্তর দিন।',
    tool_overview:'সংক্ষিপ্ত বিবরণ', tool_checkin:'দৈনিক চেক-ইন', tool_diary:'আমার ডায়েরি', tool_detector:'AI পরিবর্তন শনাক্তকারী', tool_whatif:'হোয়াট-ইফ সিমুলেটর',
    tool_graph:'সম্পর্কের গ্রাফ', tool_patterns:'প্যাটার্ন আবিষ্কার', tool_report:'সাপ্তাহিক রিপোর্ট', tool_adaptive:'অভিযোজিত প্রশ্ন', tool_voice:'ভয়েস আবেগ',
    tool_circle:'সেফ সার্কেল', tool_sos:'SOS লগ',
    tool_wellness:'ওয়েলনেস স্ক্রিনিং', tool_games:'মাইন্ড গেমস', gm_title:'🎮 মাইন্ড গেমস', gm_sub:'শিথিল হতে এবং পুনরায় মনোযোগ দিতে সাহায্য করার জন্য মজার, রঙিন ব্যায়াম।',
    tool_professionals:'পেশাদার খুঁজুন', tool_hospitals:'কাছের হাসপাতাল',
    tool_calendar:'ক্যালেন্ডার', tool_profile:'প্রোফাইল',
    ov_title:'আবার স্বাগতম', ov_streak:'দিনের স্ট্রিক 🔥', ov_baseline:'বেসলাইন স্কোর', ov_entries:'লগ করা চেক-ইন', ov_calendar:'আপনার স্ট্রিক ক্যালেন্ডার',
    ov_report:'এই সপ্তাহ এক নজরে', ov_report_view:'সম্পূর্ণ সাপ্তাহিক রিপোর্ট দেখুন →',
    ci_title:'দৈনিক চেক-ইন', ci_mood_label:'এখন আপনার মেজাজ কেমন? (0 = খুব কম, 10 = দারুণ)',
    ci_tags_label:'আজ আপনাকে কী প্রভাবিত করছে?', ci_note_label:'আপনি কি কিছু নোট করতে চান? (ঐচ্ছিক)', ci_submit:'চেক-ইন সংরক্ষণ করুন',
    di_title:'আমার ডায়েরি', di_sub:'স্বাধীনভাবে লেখার জন্য একটি ব্যক্তিগত, এনক্রিপ্ট করা জায়গা। এটি শুধু আপনিই পড়তে পারবেন।',
    di_title_label:'শিরোনাম (ঐচ্ছিক)', di_content_label:'আপনার মনে কী আছে?', di_save:'💾 এন্ট্রি সংরক্ষণ করুন', di_new:'📝 নতুন এন্ট্রি', di_entries:'আপনার এন্ট্রিগুলো',
    cd_title:'AI পরিবর্তন শনাক্তকারী', cd_sub:'পরিবর্তন আগে থেকে ধরতে আপনার সাম্প্রতিক চেক-ইনগুলোকে আপনার বেসলাইন এবং গত সপ্তাহের সাথে তুলনা করে।',
    wi_title:'হোয়াট-ইফ ডিস্ট্রেস সিমুলেটর', wi_sub:'একটি সরলীকৃত উদাহরণ মডেল — জীবনের বিষয়গুলো অনুমানকৃত কষ্টকে কীভাবে পরিবর্তন করতে পারে তা দেখতে স্লাইডারগুলো সরান।',
    rg_title:'আবেগীয় সম্পর্কের গ্রাফ', rg_sub:'আপনার জীবনের মানুষদের এবং তারা আপনাকে কেমন অনুভব করায় তা মানচিত্রে দেখান।', rg_impact:'আবেগীয় প্রভাব', rg_add:'ব্যক্তি যোগ করুন',
    pd_title:'প্যাটার্ন আবিষ্কার AI', pd_sub:'আপনার লগ করা চেক-ইনের উপর ভিত্তি করে নিয়ম-ভিত্তিক বিশ্লেষণ।',
    wr_title:'সাপ্তাহিক রিপোর্ট', wr_tags:'এই সপ্তাহে সবচেয়ে বেশি লগ করা', wr_insights:'অন্তর্দৃষ্টি', wr_download:'⬇️ রিপোর্ট ডাউনলোড করুন',
    aq_title:'অভিযোজিত AI প্রশ্ন জেনারেটর', aq_restart:'পুনরায় শুরু করুন',
    ve_title:'ভয়েস-ভিত্তিক আবেগ বিশ্লেষণ', ve_sub:'কয়েক সেকেন্ড কথা বলুন — MEDHASH আপনার ব্রাউজারে স্থানীয়ভাবে শোনে এবং আপনার কথায় আবেগ অনুমান করে।', ve_start:'🎙️ শোনা শুরু করুন',
    sc_title:'সেফ সার্কেল', sc_sub:'বিশ্বস্ত মানুষ যারা আপনি প্যানিক বাটন ব্যবহার করলে সতর্ক হন।', sc_add:'যোগাযোগ যোগ করুন',
    sl_title:'SOS লগ', sl_sub:'MEDHASH পাঠানো হিসেবে অনুকরণ করা প্রতিটি সতর্কতার স্থানীয়, এনক্রিপ্ট করা রেকর্ড।',
    sl_autoalert:'প্যানিক বাটন চাপলে স্বয়ংক্রিয়ভাবে সেফ সার্কেলকে সতর্ক করুন',
    ra_title:'দায়িত্বশীল AI ও নিরাপত্তা',
    ra_1_h:'🤖 এই প্রোটোটাইপে "AI" কীভাবে কাজ করে',
    ra_1_p:'এখানে প্রতিটি AI-লেবেলযুক্ত বৈশিষ্ট্য (পরিবর্তন শনাক্তকারী, প্যাটার্ন আবিষ্কার, অভিযোজিত প্রশ্ন, হোয়াট-ইফ সিমুলেটর, ভয়েস আবেগ) একটি স্বচ্ছ, নিয়ম-ভিত্তিক সিমুলেশন যা সম্পূর্ণভাবে আপনার ব্রাউজারে চলে। এর কোনোটিই ক্লিনিক্যাল ডায়াগনস্টিক টুল নয়, এবং কোনো ডেটা কোনো সার্ভারে পাঠানো হয় না।',
    ra_2_h:'🔒 গোপনীয়তা ও এনক্রিপশন',
    ra_2_p:'আপনার চেক-ইন এবং বেসলাইন আপনার পাসওয়ার্ড থেকে তৈরি একটি কী দিয়ে ডিভাইসেই (AES-GCM এর মাধ্যমে) এনক্রিপ্ট করা হয়। এই কারণে, "পাসওয়ার্ড ভুলে গেছেন" ব্যবহার করে পাসওয়ার্ড রিসেট করলে পুরনো এনক্রিপ্ট করা ডেটা স্থায়ীভাবে মুছে যায়।',
    ra_3_h:'🚨 SOS ও প্যানিক বাটন সম্পর্কে',
    ra_3_p:'এটি ব্যাকএন্ড সার্ভার ছাড়া একটি ডেমো প্রোটোটাইপ। সাইটের মালিক যদি একটি প্রকৃত ইমেইল সেবা সংযুক্ত করে থাকেন, তাহলে প্যানিক বাটন সেফ সার্কেল যোগাযোগগুলোতে প্রকৃত ইমেইল পাঠাতে পারে — অন্যথায় এটি শুধু আপনার ডিভাইসে লগ হয়। যাই হোক, এটি একটি পর্যবেক্ষিত জরুরি লাইন নয় — প্রকৃত জরুরি অবস্থায়, সবসময় সরাসরি স্থানীয় জরুরি সেবার সাথে যোগাযোগ করুন।',
    ra_4_h:'☎️ সংকট সম্পদ', ra_4_other:'অন্য কোথাও — অনুগ্রহ করে আপনার দেশের সংকট হেল্পলাইন খুঁজুন, বা স্থানীয় জরুরি সেবার সাথে যোগাযোগ করুন।',
    ra_5_h:'🌍 প্রবেশযোগ্যতা ও ভাষা', ra_5_p:'ইন্টারফেস লেবেলগুলো ইংরেজি, হিন্দি, স্প্যানিশ, তেলুগু, তামিল, কন্নড়, পাঞ্জাবি, বাংলা এবং ভোজপুরিতে উপলব্ধ। AI-উৎপন্ন অন্তর্দৃষ্টি বর্তমানে শুধুমাত্র ইংরেজিতে তৈরি করা হয়।',
    footer_disclaimer:'MEDHASH একটি ছাত্র/পোর্টফোলিও প্রোটোটাইপ এবং এটি লাইসেন্সপ্রাপ্ত চিকিৎসা বা সংকট-প্রতিক্রিয়া সেবা নয়। আপনি বিপদে থাকলে অবিলম্বে স্থানীয় জরুরি সেবার সাথে যোগাযোগ করুন।',
    intro_ok:'বুঝেছি, চালিয়ে যান',
    fp_assistant_title:'🌿 MEDHASH সহায়ক', fp_tab_chat:'চ্যাট', fp_tab_breathe:'শ্বাস', fp_tab_ground:'গ্রাউন্ডিং',
    fp_breathe_sub:'বৃত্তটি অনুসরণ করুন। এটি বড় হলে শ্বাস নিন, ছোট হলে ছাড়ুন।', fp_breathe_btn:'শ্বাস ব্যায়াম শুরু করুন',
    fp_ground_sub:'৫-৪-৩-২-১ গ্রাউন্ডিং কৌশল', fp_ground_btn:'পরবর্তী ধাপ',
    fp_circle_title:'🛡️ সেফ সার্কেল', fp_circle_sos:'🚨 সেফ সার্কেলে SOS পাঠান'
},
bho: {
    nav_home:'होम', nav_responsible:'जिम्मेदार AI',
    hero_title:'ई राउर एकरा अकेले ना उठावे के बा।',
    hero_tagline:'MEDHASH एगो निजी, रंगीन, AI-सहायता वाला जगह ह जे राउर मन के समझे में, बदलाव के जल्दी पहचाने में, आउर तेजी से मदद पावे में सहायता करेला — पीड़ित लोग आउर उनके सहायता करे वाला काउंसलर लोग दुनु खातिर बनल बा।',
    hero_cta_victim:'हमरा मदद चाहीं', hero_cta_counselor:'हम एगो काउंसलर बानी',
    hero_note:'🔒 ई पूरा तरह से राउर ब्राउज़र में चलेला। राउर एंट्री एह डिवाइस पर एन्क्रिप्ट रहेला।',
    features_title:'MEDHASH के भीतर सभ फीचर',
    cta_band_title:'अपना के चेक करे खातिर तइयार बानी?', cta_band_btn:'शुरू करीं — ई मुफ्त बा',
    signin_tab:'साइन इन', signup_tab:'साइन अप',
    role_victim:'🧑 पीड़ित / व्यक्ति', role_counselor:'🩺 काउंसलर',
    label_email:'ईमेल', label_password:'पासवर्ड', signin_btn:'साइन इन',
    label_name:'नाम (गुमनाम रह सकेला)', label_confirm:'पासवर्ड फिर से लिखीं',
    terms_note:'हम बुझतानी कि MEDHASH एगो सपोर्ट प्रोटोटाइप ह, आउर पेशेवर भा इमरजेंसी देखभाल के बदला नइखे।',
    signup_btn:'खाता बनाईं',
    baseline_title:'चलीं राउर मानसिक स्वास्थ्य बेसलाइन तय करीं',
    baseline_sub:'छोट, निजी, आउर खाली एह डिवाइस पर एन्क्रिप्ट होके सेव होला। ईमानदारी से जवाब दीं।',
    tool_overview:'अवलोकन', tool_checkin:'रोजाना चेक-इन', tool_diary:'हमार डायरी', tool_detector:'AI बदलाव डिटेक्टर', tool_whatif:'वाट-इफ सिम्युलेटर',
    tool_graph:'रिश्ता ग्राफ', tool_patterns:'पैटर्न खोज', tool_report:'साप्ताहिक रिपोर्ट', tool_adaptive:'अनुकूल सवाल', tool_voice:'आवाज भावना',
    tool_circle:'सेफ सर्कल', tool_sos:'SOS लॉग',
    tool_wellness:'वेलनेस स्क्रीनिंग', tool_games:'माइंड गेम्स', gm_title:'🎮 माइंड गेम्स', gm_sub:'आराम करे आउर फिर से ध्यान लगावे में मदद करे वाला मजेदार, रंगीन कसरत।',
    tool_professionals:'विशेषज्ञ खोजीं', tool_hospitals:'लगे के अस्पताल',
    tool_calendar:'कैलेंडर', tool_profile:'प्रोफाइल',
    ov_title:'फिर से स्वागत बा', ov_streak:'दिन के स्ट्रीक 🔥', ov_baseline:'बेसलाइन स्कोर', ov_entries:'दर्ज चेक-इन', ov_calendar:'राउर स्ट्रीक कैलेंडर',
    ov_report:'ई हफ्ता एक नजर में', ov_report_view:'पूरा साप्ताहिक रिपोर्ट देखीं →',
    ci_title:'रोजाना चेक-इन', ci_mood_label:'अभी राउर मूड कइसन बा? (0 = बहुत खराब, 10 = बहुत बढ़िया)',
    ci_tags_label:'आज राउर के का प्रभावित कर रहल बा?', ci_note_label:'कुछ नोट करे के चाहत बानी? (वैकल्पिक)', ci_submit:'चेक-इन सेव करीं',
    di_title:'हमार डायरी', di_sub:'खुल के लिखे खातिर एगो निजी, एन्क्रिप्टेड जगह। एकरा खाली राउर पढ़ सकीलें।',
    di_title_label:'शीर्षक (वैकल्पिक)', di_content_label:'राउर मन में का बा?', di_save:'💾 एंट्री सेव करीं', di_new:'📝 नया एंट्री', di_entries:'राउर एंट्री लोग',
    cd_title:'AI बदलाव डिटेक्टर', cd_sub:'बदलाव के जल्दी पकड़े खातिर राउर हाल के चेक-इन के राउर बेसलाइन आउर पिछला हफ्ता से तुलना करेला।',
    wi_title:'वाट-इफ डिस्ट्रेस सिम्युलेटर', wi_sub:'एगो सरल नमूना मॉडल — देखे खातिर स्लाइडर हिलाईं कि जिनगी के बात अंदाजन परेशानी के कइसे बदल सकेला।',
    rg_title:'भावनात्मक रिश्ता ग्राफ', rg_sub:'राउर जिनगी के लोग के, आउर उ राउर के कइसन महसूस करावेला, ओकर नक्शा बनाईं।', rg_impact:'भावनात्मक असर', rg_add:'व्यक्ति जोड़ीं',
    pd_title:'पैटर्न खोज AI', pd_sub:'राउर दर्ज चेक-इन पर आधारित नियम-आधारित विश्लेषण।',
    wr_title:'साप्ताहिक रिपोर्ट', wr_tags:'ई हफ्ता सबसे बेसी दर्ज', wr_insights:'जानकारी', wr_download:'⬇️ रिपोर्ट डाउनलोड करीं',
    aq_title:'अनुकूल AI सवाल जनरेटर', aq_restart:'फिर से शुरू करीं',
    ve_title:'आवाज-आधारित भावना विश्लेषण', ve_sub:'कुछ सेकंड बोलीं — MEDHASH राउर ब्राउज़र में लोकल रूप से सुनेला आउर राउर बात में भावना के अंदाजा लगावेला।', ve_start:'🎙️ सुनल शुरू करीं',
    sc_title:'सेफ सर्कल', sc_sub:'भरोसेमंद लोग जे राउर पैनिक बटन दबावे पर सतर्क हो जालें।', sc_add:'संपर्क जोड़ीं',
    sl_title:'SOS लॉग', sl_sub:'MEDHASH भेजल के नकल कइल हर अलर्ट के लोकल, एन्क्रिप्टेड रिकॉर्ड।',
    sl_autoalert:'पैनिक बटन दबावे पर सेफ सर्कल के अपने आप सतर्क करीं',
    ra_title:'जिम्मेदार AI आउर सुरक्षा',
    ra_1_h:'🤖 ई प्रोटोटाइप में "AI" कइसे काम करेला',
    ra_1_p:'इहाँ हर AI-लेबल वाला फीचर (बदलाव डिटेक्टर, पैटर्न खोज, अनुकूल सवाल, वाट-इफ सिम्युलेटर, आवाज भावना) एगो पारदर्शी, नियम-आधारित सिमुलेशन ह जे पूरा तरह से राउर ब्राउज़र में चलेला। एह में से कवनो चीज क्लिनिकल डायग्नोस्टिक टूल नइखे, आउर कवनो डेटा कवनो सर्वर पर ना भेजल जाला।',
    ra_2_h:'🔒 गोपनीयता आउर एन्क्रिप्शन',
    ra_2_p:'राउर चेक-इन आउर बेसलाइन राउर पासवर्ड से बनल चाभी से डिवाइस पर ही (AES-GCM के जरिये) एन्क्रिप्ट होला। एही से, "पासवर्ड भुला गइनी" के इस्तेमाल से पासवर्ड रीसेट कइला पर पुरान एन्क्रिप्टेड डेटा हमेशा खातिर मिट जाला।',
    ra_3_h:'🚨 SOS आउर पैनिक बटन के बारे में',
    ra_3_p:'ई बिना बैकएंड सर्वर वाला एगो डेमो प्रोटोटाइप ह। जदी साइट के मालिक असली ईमेल सेवा जोड़ले बाड़न, त पैनिक बटन सेफ सर्कल के संपर्क सभ के असली ईमेल भेज सकेला — नाहीं त ई खाली राउर डिवाइस पर लॉग होला। जे भी होखे, ई कवनो निगरानी वाला इमरजेंसी लाइन नइखे — असली इमरजेंसी में हमेशा सीधा लोकल इमरजेंसी सेवा से संपर्क करीं।',
    ra_4_h:'☎️ संकट संसाधन', ra_4_other:'कहीं आउर — कृपया अपना देश के संकट हेल्पलाइन खोजीं, भा लोकल इमरजेंसी सेवा से संपर्क करीं।',
    ra_5_h:'🌍 पहुंच आउर भाषा', ra_5_p:'इंटरफेस लेबल अंग्रेजी, हिंदी, स्पेनिश, तेलुगु, तमिल, कन्नड़, पंजाबी, बंगाली आउर भोजपुरी में उपलब्ध बा। AI-जनरेट कइल जानकारी अभी खाली अंग्रेजी में बनेला।',
    footer_disclaimer:'MEDHASH एगो स्टूडेंट/पोर्टफोलियो प्रोटोटाइप ह आउर ई कवनो लाइसेंस प्राप्त मेडिकल भा संकट-प्रतिक्रिया सेवा नइखे। जदी राउर खतरा में बानी, त तुरंत लोकल इमरजेंसी सेवा से संपर्क करीं।',
    intro_ok:'बुझा गइल, आगे बढ़ीं',
    fp_assistant_title:'🌿 MEDHASH सहायक', fp_tab_chat:'चैट', fp_tab_breathe:'सांस', fp_tab_ground:'ग्राउंडिंग',
    fp_breathe_sub:'गोला के पीछा करीं। जब ई बड़हन होखे त सांस लीं, जब छोट होखे त छोड़ीं।', fp_breathe_btn:'सांस के कसरत शुरू करीं',
    fp_ground_sub:'5-4-3-2-1 ग्राउंडिंग तकनीक', fp_ground_btn:'अगिला कदम',
    fp_circle_title:'🛡️ सेफ सर्कल', fp_circle_sos:'🚨 सेफ सर्कल के SOS भेजीं'
}
};

function applyLang(l) {
    lang = l;
    localStorage.setItem('mednova_lang', l);
    document.getElementById('langSelect').value = l;
    const dict = I18N[l] || I18N.en;
    document.querySelectorAll('[data-i18n]').forEach(el => {
        const key = el.dataset.i18n;
        if (dict[key]) el.textContent = dict[key];
    });
}

/* ---------------------------------------------------------------------
   12. THEME
--------------------------------------------------------------------- */
function applyTheme(t) {
    document.documentElement.setAttribute('data-theme', t);
    localStorage.setItem('mednova_theme', t);
    document.getElementById('themeToggle').textContent = t === 'dark' ? '☀️' : '🌙';
}

/* ---------------------------------------------------------------------
   13. INIT
--------------------------------------------------------------------- */
async function init() {
    initEmailJS();
    renderFeatureGrid();
    applyLang(lang);
    applyTheme(localStorage.getItem('mednova_theme') || 'light');
    await restoreSession();
    renderAuthNav();

    // nav
    document.querySelectorAll('[data-nav]').forEach(el => el.addEventListener('click', () => showPage(el.dataset.nav)));
    document.getElementById('langSelect').addEventListener('change', e => applyLang(e.target.value));
    document.getElementById('themeToggle').addEventListener('click', () => applyTheme(document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark'));

    // hero actions
    document.querySelectorAll('[data-action="start-victim"]').forEach(b => b.addEventListener('click', () => goRole('victim')));
    document.querySelectorAll('[data-action="start-counselor"]').forEach(b => b.addEventListener('click', () => goRole('counselor')));

    // auth
    document.querySelectorAll('.tab-btn').forEach(b => b.addEventListener('click', () => switchAuthTab(b.dataset.authtab)));
    document.getElementById('signinForm').addEventListener('submit', handleSignin);
    document.getElementById('signupForm').addEventListener('submit', handleSignup);
    document.getElementById('forgotPasswordLink').addEventListener('click', showForgotPassword);
    document.getElementById('fpSendCodeBtn').addEventListener('click', sendResetCode);
    document.getElementById('fpVerifyCodeBtn').addEventListener('click', verifyResetCode);
    document.getElementById('fpResendBtn').addEventListener('click', resendResetCode);
    document.getElementById('fpResetBtn').addEventListener('click', submitNewPassword);
    document.getElementById('fpBackToSignin').addEventListener('click', backToSigninFromForgot);

    // onboarding trigger: run when onboarding page becomes active for the first time each visit
    const onboardingObserver = new MutationObserver(() => {
        if (document.getElementById('page-onboarding').classList.contains('active')) startQuiz();
    });
    onboardingObserver.observe(document.getElementById('page-onboarding'), { attributes: true, attributeFilter: ['class'] });

    // victim sidebar
    document.querySelectorAll('#victimSidebar .side-btn').forEach(b => b.addEventListener('click', () => switchTool(b.dataset.tool)));
    document.getElementById('moodSlider').addEventListener('input', updateMoodReadout);
    document.getElementById('submitCheckin').addEventListener('click', submitCheckin);
    document.getElementById('saveDiaryBtn').addEventListener('click', saveDiaryEntry);
    document.getElementById('newDiaryBtn').addEventListener('click', renderDiaryTool);
    document.getElementById('addRelBtn').addEventListener('click', addRelationship);
    document.getElementById('downloadReportBtn').addEventListener('click', downloadWeeklyReport);
    document.getElementById('viewFullReportBtn').addEventListener('click', () => switchTool('report'));
    document.getElementById('addCircleBtn').addEventListener('click', addCircleContact);
    document.getElementById('autoAlertToggle').addEventListener('change', toggleAutoAlert);
    document.getElementById('restartAdaptive').addEventListener('click', () => { adaptiveNode = 'start'; renderAdaptive(); });
    document.getElementById('voiceBtn').addEventListener('click', startVoiceListening);
    document.getElementById('runWellnessBtn').addEventListener('click', runWellnessCheck);
    document.querySelectorAll('.game-tab').forEach(b => b.addEventListener('click', () => switchGameTab(b.dataset.game)));
    document.getElementById('memNewGameBtn').addEventListener('click', newMemoryGame);
    document.getElementById('gameBreatheToggle').addEventListener('click', toggleGameBreathe);
    document.getElementById('wordCheckBtn').addEventListener('click', checkWordGuess);
    document.getElementById('wordHintBtn').addEventListener('click', hintWordPuzzle);
    document.getElementById('wordSkipBtn').addEventListener('click', skipWordPuzzle);
    document.getElementById('wordGuessInput').addEventListener('keydown', e => { if (e.key === 'Enter') checkWordGuess(); });
    document.getElementById('focusStartBtn').addEventListener('click', startFocusGame);

    // counsellor dashboard
    document.getElementById('addPatientBtn').addEventListener('click', addPatient);
    document.getElementById('newPatientMood').addEventListener('input', e => document.getElementById('newPatientMoodVal').textContent = e.target.value);
    document.getElementById('patientSearch').addEventListener('input', e => { patientSearchTerm = e.target.value; renderPatientList(); });
    document.getElementById('patientFilter').addEventListener('change', e => { patientFilterMode = e.target.value; renderPatientList(); });
    document.getElementById('patientSort').addEventListener('change', e => { patientSortMode = e.target.value; renderPatientList(); });
    document.getElementById('startCameraBtn').addEventListener('click', startCameraTool);
    document.getElementById('stopCameraBtn').addEventListener('click', stopCameraTool);
    document.querySelectorAll('button[data-prof]').forEach(b => b.addEventListener('click', () => requestProfessional(b.dataset.prof)));
    document.getElementById('profUseLocationBtn').addEventListener('click', useMyLocationForProfessionals);
    document.getElementById('findHospitalsBtn').addEventListener('click', () => switchTool('hospitals'));
    document.getElementById('getLocationBtn').addEventListener('click', getLocationTool);
    document.getElementById('ucPrev').addEventListener('click', ucPrevMonth);
    document.getElementById('ucNext').addEventListener('click', ucNextMonth);
    document.getElementById('saveProfileBtn').addEventListener('click', saveProfileTool);
    document.getElementById('profilePhotoInput').addEventListener('change', handlePhotoSelect);
    document.getElementById('removePhotoBtn').addEventListener('click', removePhoto);
    setInterval(updateLiveClock, 1000);
    updateLiveClock();

    // corners
    document.getElementById('streakCorner').addEventListener('click', () => { if (currentUser && currentUser.role === 'victim') { showPage('victim'); switchTool('overview'); } else goRole('victim'); });
    document.getElementById('safeCircleCorner').addEventListener('click', () => { togglePanel('safeCirclePanel'); renderQuickCircle(); });
    document.getElementById('assistantCorner').addEventListener('click', () => { togglePanel('assistantPanel'); initAssistantGreeting(); });
    document.getElementById('panicCorner').addEventListener('click', triggerPanic);
    document.querySelectorAll('.fp-close').forEach(b => b.addEventListener('click', () => closePanel(b.dataset.close)));

    // assistant panel tabs
    document.querySelectorAll('#assistantPanel .fp-tab').forEach(b => b.addEventListener('click', () => switchFpTab(b.dataset.fptab)));
    document.getElementById('assistantSend').addEventListener('click', () => {
        const input = document.getElementById('assistantInput');
        if (input.value.trim()) { assistantRespond(input.value.trim()); input.value = ''; }
    });
    document.getElementById('assistantInput').addEventListener('keydown', e => {
        if (e.key === 'Enter') document.getElementById('assistantSend').click();
    });
    document.getElementById('breatheToggle').addEventListener('click', toggleBreathe);
    document.getElementById('groundNext').addEventListener('click', nextGroundStep);

    // quick safe circle panel
    document.getElementById('quickSosBtn').addEventListener('click', triggerPanic);

    // intro modal
    document.getElementById('introOk').addEventListener('click', () => document.getElementById('introBackdrop').classList.remove('open'));

    showPage('home');
}

init();
