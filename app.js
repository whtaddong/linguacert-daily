(() => {
  'use strict';

  const STORAGE_KEY = 'linguacert_daily_state_v1';
  const DATA = window.LINGUA_DATA;

  const DEFAULT_STATE = {
    theme: 'dark',
    langFilter: 'all',
    dailyGoal: 15,
    reminderTime: '21:00',
    lastRemindedDate: null,
    srs: {},        // { [cardId]: { reps, interval, ease, due } }
    dailyLogs: {},  // { 'YYYY-MM-DD': count }
    roadmapDone: {} // { [stepId]: true }
  };

  let state = loadState();
  let cramMode = false;
  let currentCard = null;
  let cardRevealed = false;
  let deferredInstallPrompt = null;

  // Focus timer state
  let timerTotalSec = 15 * 60;
  let timerRemainSec = 15 * 60;
  let timerHandle = null;

  // OPIc state
  let opicIdx = 0;
  let opicSec = 0;
  let opicTimerHandle = null;
  let mediaRecorder = null;
  let recordedChunks = [];

  // Quiz state
  let quizPool = [];
  let quizIdx = 0;
  let quizCorrect = 0;
  let quizAnswered = 0;
  let quizLocked = false;

  /* ==================== Helpers ==================== */
  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return structuredClone(DEFAULT_STATE);
      return { ...structuredClone(DEFAULT_STATE), ...JSON.parse(raw) };
    } catch {
      return structuredClone(DEFAULT_STATE);
    }
  }

  function saveState() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch {
      showToast('저장 공간이 부족하여 일부 기록을 저장하지 못했습니다.');
    }
  }

  function todayKey(offsetDays = 0) {
    const d = new Date();
    d.setDate(d.getDate() + offsetDays);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  function formatTimeKorean(hhmm) {
    const [hStr, mStr] = (hhmm || '21:00').split(':');
    const h = Number(hStr);
    const period = h >= 12 ? '오후' : '오전';
    const h12 = h % 12 === 0 ? 12 : h % 12;
    return `${period} ${h12}:${mStr}`;
  }

  function langLabel(lang) {
    if (lang === 'opic') return '🇺🇸 OPIc IM2';
    if (lang === 'jlpt') return '🇯🇵 JLPT N5';
    return '🇨🇳 HSK 1~2급';
  }

  function showToast(msg) {
    const el = document.getElementById('toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => el.classList.remove('show'), 2600);
  }

  function speakText(text, lang = 'en-US', rate = 1.0) {
    if (!text) return;
    if (!('speechSynthesis' in window)) {
      showToast('이 브라우저는 음성 합성을 지원하지 않습니다.');
      return;
    }
    window.speechSynthesis.cancel();
    const utter = new SpeechSynthesisUtterance(text);
    utter.lang = lang;
    utter.rate = rate;
    window.speechSynthesis.speak(utter);
  }

  function playChime() {
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      [523.25, 659.25, 783.99].forEach((freq, i) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.value = freq;
        gain.gain.setValueAtTime(0.12, ctx.currentTime + i * 0.14);
        gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + i * 0.14 + 0.35);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(ctx.currentTime + i * 0.14);
        osc.stop(ctx.currentTime + i * 0.14 + 0.35);
      });
    } catch {
      // AudioContext optional
    }
  }

  /* ==================== SM-2 SRS Engine ==================== */
  function getCardProgress(cardId) {
    return state.srs[cardId] || { reps: 0, interval: 0, ease: 2.5, due: 0 };
  }

  function isCardDue(cardId, now = Date.now()) {
    const p = getCardProgress(cardId);
    return p.due <= now;
  }

  function reviewCardSM2(cardId, quality) {
    // quality: 1 (Again), 3 (Hard), 4 (Good), 5 (Easy)
    const now = Date.now();
    const p = { ...getCardProgress(cardId) };
    const DAY = 24 * 60 * 60 * 1000;

    if (quality < 3) {
      p.reps = 0;
      p.interval = 0;
      p.due = now + 60 * 1000; // 1 minute later
    } else {
      if (p.reps === 0) {
        p.interval = quality === 5 ? 4 : quality === 4 ? 1 : 1;
      } else if (p.reps === 1) {
        p.interval = quality === 5 ? 6 : quality === 4 ? 3 : 2;
      } else {
        const mult = quality === 3 ? 1.2 : quality === 5 ? p.ease * 1.3 : p.ease;
        p.interval = Math.max(1, Math.round(p.interval * mult));
      }
      p.reps += 1;
      p.ease = Math.max(1.3, p.ease + (0.1 - (5 - quality) * (0.08 + (5 - quality) * 0.02)));
      p.due = now + p.interval * DAY;
    }

    state.srs[cardId] = p;
    const tk = todayKey();
    state.dailyLogs[tk] = (state.dailyLogs[tk] || 0) + 1;
    saveState();
  }

  function previewIntervalLabel(cardId, quality) {
    const p = getCardProgress(cardId);
    if (quality < 3) return '1분 후';
    let days;
    if (p.reps === 0) days = quality === 5 ? 4 : 1;
    else if (p.reps === 1) days = quality === 5 ? 6 : quality === 4 ? 3 : 2;
    else {
      const mult = quality === 3 ? 1.2 : quality === 5 ? p.ease * 1.3 : p.ease;
      days = Math.max(1, Math.round(p.interval * mult));
    }
    return `${days}일 후`;
  }

  function getFilteredCards() {
    if (state.langFilter === 'all') return DATA.cards;
    return DATA.cards.filter((c) => c.lang === state.langFilter);
  }

  function getDueCards(lang = state.langFilter) {
    const now = Date.now();
    return DATA.cards
      .filter((c) => (lang === 'all' ? true : c.lang === lang))
      .filter((c) => isCardDue(c.id, now))
      .sort((a, b) => getCardProgress(a.id).due - getCardProgress(b.id).due);
  }

  function calculateStreak() {
    let streak = 0;
    let offset = 0;
    if ((state.dailyLogs[todayKey(0)] || 0) === 0) {
      offset = -1; // 아직 오늘 공부 전이면 어제까지 연속일 계산
    }
    while ((state.dailyLogs[todayKey(offset)] || 0) > 0) {
      streak += 1;
      offset -= 1;
    }
    return streak;
  }

  /* ==================== Navigation & Theme ==================== */
  function applyTheme() {
    document.documentElement.setAttribute('data-theme', state.theme);
    const btn = document.getElementById('btn-theme-toggle');
    btn.textContent = state.theme === 'dark' ? '☀️' : '🌙';
  }

  function switchTab(tabName) {
    document.querySelectorAll('.view').forEach((v) => v.classList.remove('active'));
    document.querySelectorAll('.nav-item').forEach((n) => n.classList.remove('active'));
    const targetView = document.getElementById(`view-${tabName}`);
    const targetNav = document.querySelector(`.nav-item[data-tab="${tabName}"]`);
    if (targetView) targetView.classList.add('active');
    if (targetNav) targetNav.classList.add('active');

    if (tabName === 'home') renderHome();
    if (tabName === 'srs') renderSRS();
    if (tabName === 'practice') {
      renderOPIc();
      renderQuiz();
    }
    if (tabName === 'library') renderLibrary();
    if (tabName === 'settings') renderSettings();
  }

  /* ==================== Tab 1: Home Dashboard ==================== */
  function renderHome() {
    const todayCount = state.dailyLogs[todayKey()] || 0;
    const goal = state.dailyGoal || 15;
    const pct = Math.min(100, Math.round((todayCount / goal) * 100));
    const dueAll = getDueCards(state.langFilter);

    document.getElementById('reminder-pill').textContent = `⏰ 매일 ${formatTimeKorean(state.reminderTime)} 알림`;
    document.getElementById('stat-streak').textContent = calculateStreak();
    document.getElementById('stat-today-progress').textContent = `${todayCount} / ${goal} 카드`;
    document.getElementById('today-progress-bar').style.width = `${pct}%`;
    document.getElementById('stat-due-count').textContent = dueAll.length;

    document.getElementById('stat-opic-due').textContent = getDueCards('opic').length;
    document.getElementById('stat-jlpt-due').textContent = getDueCards('jlpt').length;
    document.getElementById('stat-hsk-due').textContent = getDueCards('hsk').length;

    const mastered = Object.values(state.srs).filter((p) => p.interval >= 3).length;
    document.getElementById('stat-total-mastered').textContent = `마스터 ${mastered} / ${DATA.cards.length}장`;

    // 7-day heatmap
    const daysKo = ['일', '월', '화', '수', '목', '금', '토'];
    const heatmap = document.getElementById('weekly-heatmap');
    heatmap.innerHTML = '';
    for (let i = -6; i <= 0; i++) {
      const k = todayKey(i);
      const count = state.dailyLogs[k] || 0;
      const d = new Date();
      d.setDate(d.getDate() + i);
      const lvl = count >= goal ? 'lvl-3' : count >= Math.ceil(goal / 2) ? 'lvl-2' : count > 0 ? 'lvl-1' : '';
      const cell = document.createElement('div');
      cell.className = 'heat-cell';
      cell.innerHTML = `
        <div class="heat-box ${lvl}">${count || '·'}</div>
        <span class="heat-day">${i === 0 ? '오늘' : daysKo[d.getDay()]}</span>
      `;
      heatmap.appendChild(cell);
    }
  }

  /* ==================== 15-Min Focus Timer ==================== */
  function updateTimerUI() {
    const m = String(Math.floor(timerRemainSec / 60)).padStart(2, '0');
    const s = String(timerRemainSec % 60).padStart(2, '0');
    document.getElementById('timer-display').textContent = `${m}:${s}`;
  }

  function toggleTimer() {
    const btn = document.getElementById('btn-timer-toggle');
    const status = document.getElementById('timer-status');
    if (timerHandle) {
      clearInterval(timerHandle);
      timerHandle = null;
      btn.textContent = '계속하기';
      status.textContent = '일시정지';
      return;
    }
    btn.textContent = '일시정지';
    status.textContent = '집중 중 🔥';
    timerHandle = setInterval(() => {
      timerRemainSec -= 1;
      updateTimerUI();
      if (timerRemainSec <= 0) {
        clearInterval(timerHandle);
        timerHandle = null;
        btn.textContent = '시작';
        status.textContent = '완료! 🎉';
        playChime();
        showToast('집중 학습 타이머를 완료했습니다! 훌륭해요 🎉');
        sendLocalNotification('⏱️ 15분 집중 학습 완료!', '오늘의 학습 루틴을 멋지게 해냈습니다.');
      }
    }, 1000);
  }

  function resetTimer(minutes) {
    if (timerHandle) {
      clearInterval(timerHandle);
      timerHandle = null;
    }
    if (minutes) timerTotalSec = minutes * 60;
    timerRemainSec = timerTotalSec;
    updateTimerUI();
    document.getElementById('btn-timer-toggle').textContent = '시작';
    document.getElementById('timer-status').textContent = '준비됨';
  }

  /* ==================== Tab 2: SRS Flashcards ==================== */
  function renderSRS() {
    const stage = document.getElementById('srs-stage');
    const empty = document.getElementById('srs-empty');
    const info = document.getElementById('srs-queue-info');
    const cramBtn = document.getElementById('btn-srs-cram');
    cramBtn.classList.toggle('active', cramMode);

    const queue = cramMode ? getFilteredCards() : getDueCards(state.langFilter);
    if (queue.length === 0) {
      stage.innerHTML = '';
      empty.hidden = false;
      info.textContent = '오늘 예정된 복습을 모두 마쳤습니다.';
      return;
    }

    empty.hidden = true;
    if (!currentCard || !queue.some((c) => c.id === currentCard.id)) {
      currentCard = queue[0];
      cardRevealed = false;
    }

    info.textContent = cramMode
      ? `전체 복습 모드 · 총 ${queue.length}장`
      : `오늘 복습 대기 ${queue.length}장 · 망각 곡선 자동 스케줄링`;

    const c = currentCard;
    const hasAudio = Boolean(c.speakText);

    stage.innerHTML = `
      <div class="flashcard">
        <div>
          <div class="fc-top">
            <span class="badge-lang ${c.lang}">${langLabel(c.lang)}</span>
            <span class="fc-category">${c.category}</span>
          </div>
          <div class="fc-body">
            <div class="fc-front">${escapeHtml(c.front)}</div>
            ${c.sub ? `<div class="fc-sub">${escapeHtml(c.sub)}</div>` : ''}
            ${hasAudio ? `
              <div class="fc-audio-row">
                <button class="btn btn-secondary btn-sm" id="btn-fc-speak">🔊 발음 듣기</button>
                <button class="btn btn-secondary btn-sm" id="btn-fc-slow">🐢 천천히 (0.75x)</button>
              </div>
            ` : ''}
          </div>
        </div>

        ${cardRevealed ? `
          <div>
            <div class="fc-divider"></div>
            <div class="fc-answer">${escapeHtml(c.answer)}</div>
            ${c.tip ? `<div class="fc-tip">💡 ${escapeHtml(c.tip)}</div>` : ''}
            <div class="srs-rating-grid">
              <button class="rate-btn again" data-q="1"><strong>다시</strong><small>${previewIntervalLabel(c.id, 1)}</small></button>
              <button class="rate-btn hard" data-q="3"><strong>어려움</strong><small>${previewIntervalLabel(c.id, 3)}</small></button>
              <button class="rate-btn good" data-q="4"><strong>보통</strong><small>${previewIntervalLabel(c.id, 4)}</small></button>
              <button class="rate-btn easy" data-q="5"><strong>쉬움</strong><small>${previewIntervalLabel(c.id, 5)}</small></button>
            </div>
          </div>
        ` : `
          <button class="btn btn-primary btn-full" id="btn-fc-reveal">정답 확인하기 (능동 회상)</button>
        `}
      </div>
    `;

    if (hasAudio) {
      document.getElementById('btn-fc-speak').onclick = () => speakText(c.speakText, c.speakLang, 1.0);
      document.getElementById('btn-fc-slow').onclick = () => speakText(c.speakText, c.speakLang, 0.75);
    }

    const revealBtn = document.getElementById('btn-fc-reveal');
    if (revealBtn) {
      revealBtn.onclick = () => {
        cardRevealed = true;
        renderSRS();
      };
    }

    stage.querySelectorAll('.rate-btn').forEach((btn) => {
      btn.onclick = () => {
        const q = Number(btn.dataset.q);
        reviewCardSM2(c.id, q);
        if (cramMode) {
          const idx = queue.findIndex((x) => x.id === c.id);
          currentCard = queue[(idx + 1) % queue.length];
        } else {
          currentCard = null;
        }
        cardRevealed = false;
        renderSRS();
        renderHome();
      };
    });
  }

  /* ==================== Tab 3: OPIc Speaking & Quiz ==================== */
  function renderOPIc() {
    const p = DATA.opicPrompts[opicIdx % DATA.opicPrompts.length];
    document.getElementById('opic-topic-tag').textContent = p.topic;
    document.getElementById('opic-question-text').textContent = p.question;
    document.getElementById('opic-question-ko').textContent = p.ko;
    const hintBox = document.getElementById('opic-hint-box');
    hintBox.textContent = p.hint;
    hintBox.hidden = true;

    const list = document.getElementById('opic-checklist');
    if (!list.dataset.initialized) {
      list.dataset.initialized = '1';
      list.innerHTML = DATA.opicChecklist.map((item, i) => `
        <label class="check-item">
          <input type="checkbox" data-check="${i}" />
          <span>${escapeHtml(item)}</span>
        </label>
      `).join('');
      list.addEventListener('change', updateOPIcCheckScore);
    }
    updateOPIcCheckScore();
  }

  function updateOPIcCheckScore() {
    const boxes = document.querySelectorAll('#opic-checklist input[type="checkbox"]');
    let checked = 0;
    boxes.forEach((b) => {
      b.closest('.check-item').classList.toggle('checked', b.checked);
      if (b.checked) checked += 1;
    });
    document.getElementById('opic-check-score').textContent = `${checked} / ${boxes.length}`;
  }

  function updateOPIcTimerUI() {
    const m = String(Math.floor(opicSec / 60)).padStart(2, '0');
    const s = String(opicSec % 60).padStart(2, '0');
    document.getElementById('opic-timer').textContent = `${m}:${s} / 01:00`;
  }

  async function toggleOPIcRecording() {
    const btn = document.getElementById('btn-record-toggle');
    const status = document.getElementById('record-status');
    const player = document.getElementById('record-playback');

    if (opicTimerHandle) {
      // Stop
      clearInterval(opicTimerHandle);
      opicTimerHandle = null;
      btn.textContent = '● 녹음 시작';
      if (mediaRecorder && mediaRecorder.state === 'recording') {
        mediaRecorder.stop();
      } else {
        status.textContent = `연습 완료 (${opicSec}초 발화). 아래 체크리스트로 스스로 점검해 보세요!`;
      }
      return;
    }

    // Start
    opicSec = 0;
    updateOPIcTimerUI();
    player.hidden = true;
    btn.textContent = '■ 녹음 중지';

    opicTimerHandle = setInterval(() => {
      opicSec += 1;
      updateOPIcTimerUI();
      if (opicSec === 60) {
        playChime();
        showToast('1분 도달! 자연스럽게 마무리 문장(Wrap-up)을 말해보세요.');
      }
    }, 1000);

    if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        recordedChunks = [];
        mediaRecorder = new MediaRecorder(stream);
        mediaRecorder.ondataavailable = (e) => {
          if (e.data.size > 0) recordedChunks.push(e.data);
        };
        mediaRecorder.onstop = () => {
          stream.getTracks().forEach((t) => t.stop());
          const blob = new Blob(recordedChunks, { type: 'audio/webm' });
          player.src = URL.createObjectURL(blob);
          player.hidden = false;
          status.textContent = `녹음 완료 (${opicSec}초)! 재생해서 3초 이상 침묵 구간이 없는지 확인해 보세요.`;
        };
        mediaRecorder.start();
        status.textContent = '🎙️ 녹음 중... 45초~1분 15초를 목표로 자연스럽게 말해 보세요!';
      } catch {
        status.textContent = '⏱️ 마이크 권한 없이 1분 타이머 모드로 진행 중입니다. 소리 내어 말해 보세요!';
      }
    } else {
      status.textContent = '⏱️ 1분 타이머 모드로 진행 중입니다. 소리 내어 말해 보세요!';
    }
  }

  function buildQuizPool() {
    const lang = state.langFilter === 'jlpt' || state.langFilter === 'hsk' ? state.langFilter : 'all';
    const items = DATA.quizzes.filter((q) => (lang === 'all' ? true : q.lang === lang));
    quizPool = [...items].sort(() => Math.random() - 0.5);
    quizIdx = 0;
  }

  function renderQuiz() {
    if (quizPool.length === 0) buildQuizPool();
    const q = quizPool[quizIdx % quizPool.length];
    quizLocked = false;

    const badge = document.getElementById('quiz-lang-badge');
    badge.className = `badge-lang ${q.lang}`;
    badge.textContent = langLabel(q.lang);
    document.getElementById('quiz-score-label').textContent = `정답 ${quizCorrect} / ${quizAnswered}`;
    document.getElementById('quiz-question-text').textContent = q.question;
    document.getElementById('quiz-sub-text').textContent = q.sub;
    document.getElementById('btn-quiz-speak').onclick = () => speakText(q.speakText, q.speakLang, 0.9);

    const optWrap = document.getElementById('quiz-options');
    const feedback = document.getElementById('quiz-feedback');
    const nextBtn = document.getElementById('btn-quiz-next');
    feedback.hidden = true;
    nextBtn.hidden = true;

    optWrap.innerHTML = q.options.map((opt, i) => `
      <button class="quiz-opt" data-idx="${i}">${i + 1}. ${escapeHtml(opt)}</button>
    `).join('');

    optWrap.querySelectorAll('.quiz-opt').forEach((btn) => {
      btn.onclick = () => {
        if (quizLocked) return;
        quizLocked = true;
        const chosen = Number(btn.dataset.idx);
        quizAnswered += 1;
        const isCorrect = chosen === q.answer;
        if (isCorrect) {
          quizCorrect += 1;
          btn.classList.add('correct');
        } else {
          btn.classList.add('wrong');
          optWrap.querySelector(`.quiz-opt[data-idx="${q.answer}"]`).classList.add('correct');
        }
        const tk = todayKey();
        state.dailyLogs[tk] = (state.dailyLogs[tk] || 0) + 1;
        saveState();

        feedback.innerHTML = `<strong>${isCorrect ? '✅ 정답입니다!' : '❌ 아쉽네요!'}</strong><br>${escapeHtml(q.explain)}`;
        feedback.hidden = false;
        nextBtn.hidden = false;
        document.getElementById('quiz-score-label').textContent = `정답 ${quizCorrect} / ${quizAnswered}`;
      };
    });
  }

  /* ==================== Tab 4: Library & Roadmap ==================== */
  function renderLibrary() {
    const langs = state.langFilter === 'all' ? ['opic', 'jlpt', 'hsk'] : [state.langFilter];

    // Roadmaps
    const rmEl = document.getElementById('roadmap-container');
    rmEl.innerHTML = langs.map((lang) => {
      const rm = DATA.roadmaps[lang];
      const doneCount = rm.steps.filter((s) => state.roadmapDone[s.id]).length;
      return `
        <div class="card" style="margin-bottom:12px">
          <div class="card-header">
            <h3>${escapeHtml(rm.title)}</h3>
            <span class="chip">${doneCount} / ${rm.steps.length}</span>
          </div>
          <div class="checklist">
            ${rm.steps.map((s) => `
              <label class="check-item ${state.roadmapDone[s.id] ? 'checked' : ''}">
                <input type="checkbox" data-rm="${s.id}" ${state.roadmapDone[s.id] ? 'checked' : ''} />
                <span>${escapeHtml(s.text)}</span>
              </label>
            `).join('')}
          </div>
        </div>
      `;
    }).join('');

    rmEl.querySelectorAll('input[data-rm]').forEach((cb) => {
      cb.onchange = () => {
        state.roadmapDone[cb.dataset.rm] = cb.checked;
        saveState();
        renderLibrary();
      };
    });

    // Resources
    const resEl = document.getElementById('resources-container');
    resEl.innerHTML = langs.map((lang) => {
      const list = DATA.resources[lang];
      const groups = [...new Set(list.map((x) => x.group))];
      return `
        <div class="card" style="margin-bottom:12px">
          <div class="card-header">
            <h3>${langLabel(lang)} 공식 무료 자료</h3>
            <span class="chip">${list.length}개</span>
          </div>
          ${groups.map((g) => `
            <div class="res-group-title">${escapeHtml(g)}</div>
            ${list.filter((x) => x.group === g).map((item) => `
              <a class="res-link-card" href="${item.url}" target="_blank" rel="noopener noreferrer">
                <div>
                  <strong>${escapeHtml(item.name)}</strong>
                  <small>${escapeHtml(item.desc)}</small>
                </div>
                <span class="res-arrow">↗</span>
              </a>
            `).join('')}
          `).join('')}
        </div>
      `;
    }).join('');
  }

  /* ==================== Tab 5: Notifications & Settings ==================== */
  function renderSettings() {
    document.getElementById('input-reminder-time').value = state.reminderTime || '21:00';
    document.getElementById('input-daily-goal').value = String(state.dailyGoal || 15);
    const badge = document.getElementById('notif-permission-badge');
    if (!('Notification' in window)) {
      badge.textContent = '미지원';
    } else if (Notification.permission === 'granted') {
      badge.textContent = '알림 허용됨 ✅';
    } else if (Notification.permission === 'denied') {
      badge.textContent = '차단됨';
    } else {
      badge.textContent = '허용 필요';
    }
  }

  async function requestNotificationPermission() {
    if (!('Notification' in window)) {
      showToast('이 브라우저는 웹 알림을 지원하지 않습니다. 아래 .ics 캘린더 알림을 이용해 주세요!');
      return;
    }
    const perm = await Notification.requestPermission();
    renderSettings();
    if (perm === 'granted') {
      showToast(`알림이 허용되었습니다! 매일 ${formatTimeKorean(state.reminderTime)}에 알려드릴게요.`);
      sendLocalNotification('🔔 LinguaCert Daily 알림 활성화', `매일 ${formatTimeKorean(state.reminderTime)} 학습 알림이 설정되었습니다.`);
    } else {
      showToast('브라우저 알림이 차단되었습니다. 아래 .ics 캘린더 알림을 사용해 보세요.');
    }
  }

  function sendLocalNotification(title, body) {
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    if (navigator.serviceWorker && navigator.serviceWorker.controller) {
      navigator.serviceWorker.ready.then((reg) => {
        reg.showNotification(title, { body, icon: './icon.svg', badge: './icon.svg' });
      }).catch(() => new Notification(title, { body }));
    } else {
      new Notification(title, { body });
    }
  }

  function checkDailyReminderTick() {
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, '0');
    const mm = String(now.getMinutes()).padStart(2, '0');
    const currentHHMM = `${hh}:${mm}`;
    const tk = todayKey();
    if (currentHHMM === (state.reminderTime || '21:00') && state.lastRemindedDate !== tk) {
      state.lastRemindedDate = tk;
      saveState();
      const due = getDueCards('all').length;
      sendLocalNotification(
        '🌙 매일 9시 외국어 학습 시간!',
        `오늘 복습 대기 카드가 ${due}장 있어요. 15분만 투자해 연속 학습일을 이어가세요!`
      );
      showToast('🔔 오늘의 학습 시간입니다! 15분 복습을 시작해 보세요.');
    }
  }

  function downloadDailyICS() {
    const [hh, mm] = (state.reminderTime || '21:00').split(':');
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, '0');
    const d = String(now.getDate()).padStart(2, '0');
    const startLocal = `${y}${m}${d}T${hh}${mm}00`;
    const endDate = new Date(y, now.getMonth(), now.getDate(), Number(hh), Number(mm) + 15);
    const eh = String(endDate.getHours()).padStart(2, '0');
    const em = String(endDate.getMinutes()).padStart(2, '0');
    const endLocal = `${y}${m}${d}T${eh}${em}00`;

    const ics = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//LinguaCert Daily//KR',
      'CALSCALE:GREGORIAN',
      'BEGIN:VEVENT',
      `UID:linguacert-daily-${Date.now()}@local`,
      `DTSTART;TZID=Asia/Seoul:${startLocal}`,
      `DTEND;TZID=Asia/Seoul:${endLocal}`,
      'RRULE:FREQ=DAILY',
      'SUMMARY:📚 외국어 자격증 15분 복습 (OPIc · JLPT · HSK)',
      'DESCRIPTION:LinguaCert Daily 앱을 열어 오늘의 SM-2 간격 반복 카드와 실전 스피킹/퀴즈를 완료하세요!',
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      'DESCRIPTION:오늘의 외국어 15분 학습 시간입니다!',
      'TRIGGER:-PT0M',
      'END:VALARM',
      'END:VEVENT',
      'END:VCALENDAR'
    ].join('\r\n');

    const blob = new Blob([ics], { type: 'text/calendar;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `linguacert-daily-${hh}${mm}.ics`;
    a.click();
    showToast(`매일 ${formatTimeKorean(state.reminderTime)} 반복 캘린더(.ics)를 다운로드했습니다!`);
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  /* ==================== Init & Events ==================== */
  function init() {
    applyTheme();

    // Register Service Worker
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }

    // PWA Install Prompt
    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      deferredInstallPrompt = e;
      document.getElementById('btn-install-pwa').hidden = false;
    });

    document.getElementById('btn-install-pwa').onclick = async () => {
      if (!deferredInstallPrompt) return;
      deferredInstallPrompt.prompt();
      await deferredInstallPrompt.userChoice;
      deferredInstallPrompt = null;
      document.getElementById('btn-install-pwa').hidden = true;
    };

    // Theme toggle
    document.getElementById('btn-theme-toggle').onclick = () => {
      state.theme = state.theme === 'dark' ? 'light' : 'dark';
      saveState();
      applyTheme();
    };

    // Language filter pills
    document.querySelectorAll('.lang-pill').forEach((pill) => {
      if (pill.dataset.lang === state.langFilter) pill.classList.add('active');
      else pill.classList.remove('active');

      pill.onclick = () => {
        state.langFilter = pill.dataset.lang;
        saveState();
        document.querySelectorAll('.lang-pill').forEach((p) => p.classList.toggle('active', p === pill));
        currentCard = null;
        buildQuizPool();
        renderHome();
        if (document.getElementById('view-srs').classList.contains('active')) renderSRS();
        if (document.getElementById('view-practice').classList.contains('active')) renderQuiz();
        if (document.getElementById('view-library').classList.contains('active')) renderLibrary();
      };
    });

    // Bottom navigation
    document.querySelectorAll('.nav-item').forEach((item) => {
      item.onclick = () => switchTab(item.dataset.tab);
    });

    // Quick links
    document.querySelectorAll('[data-goto]').forEach((el) => {
      el.onclick = () => {
        const tab = el.dataset.goto;
        switchTab(tab);
        if (el.dataset.practice) {
          document.querySelectorAll('#view-practice .segment-btn').forEach((b) => {
            b.classList.toggle('active', b.dataset.subtab === el.dataset.practice);
          });
          document.querySelectorAll('#view-practice .subtab').forEach((s) => {
            s.classList.toggle('active', s.id === `subtab-${el.dataset.practice}`);
          });
        }
      };
    });

    // Home buttons
    document.getElementById('btn-start-srs').onclick = () => {
      cramMode = false;
      switchTab('srs');
    };
    document.getElementById('btn-timer-toggle').onclick = toggleTimer;
    document.getElementById('btn-timer-reset').onclick = () => resetTimer();
    document.querySelectorAll('.timer-presets .chip-btn').forEach((btn) => {
      btn.onclick = () => {
        document.querySelectorAll('.timer-presets .chip-btn').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        resetTimer(Number(btn.dataset.minutes));
      };
    });

    // SRS buttons
    document.getElementById('btn-srs-cram').onclick = () => {
      cramMode = !cramMode;
      currentCard = null;
      cardRevealed = false;
      renderSRS();
    };
    document.getElementById('btn-empty-cram').onclick = () => {
      cramMode = true;
      currentCard = null;
      cardRevealed = false;
      renderSRS();
    };

    // Practice segments
    document.querySelectorAll('#view-practice .segment-btn').forEach((btn) => {
      btn.onclick = () => {
        document.querySelectorAll('#view-practice .segment-btn').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        document.querySelectorAll('#view-practice .subtab').forEach((s) => {
          s.classList.toggle('active', s.id === `subtab-${btn.dataset.subtab}`);
        });
      };
    });

    // Library segments
    document.querySelectorAll('#view-library .segment-btn').forEach((btn) => {
      btn.onclick = () => {
        document.querySelectorAll('#view-library .segment-btn').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        document.querySelectorAll('#view-library .subtab').forEach((s) => {
          s.classList.toggle('active', s.id === `libtab-${btn.dataset.libtab}`);
        });
      };
    });

    // OPIc controls
    document.getElementById('btn-opic-next').onclick = () => {
      opicIdx = (opicIdx + 1) % DATA.opicPrompts.length;
      renderOPIc();
    };
    document.getElementById('btn-opic-listen').onclick = () => {
      const p = DATA.opicPrompts[opicIdx % DATA.opicPrompts.length];
      speakText(p.question, 'en-US', 0.95);
    };
    document.getElementById('btn-opic-hint-toggle').onclick = () => {
      const box = document.getElementById('opic-hint-box');
      box.hidden = !box.hidden;
    };
    document.getElementById('btn-record-toggle').onclick = toggleOPIcRecording;
    document.getElementById('btn-opic-timer-reset').onclick = () => {
      if (opicTimerHandle) {
        clearInterval(opicTimerHandle);
        opicTimerHandle = null;
      }
      opicSec = 0;
      updateOPIcTimerUI();
      document.getElementById('btn-record-toggle').textContent = '● 녹음 시작';
    };

    // Quiz next
    document.getElementById('btn-quiz-next').onclick = () => {
      quizIdx += 1;
      renderQuiz();
    };

    // Settings controls
    document.getElementById('input-reminder-time').onchange = (e) => {
      state.reminderTime = e.target.value || '21:00';
      state.lastRemindedDate = null;
      saveState();
      renderHome();
      showToast(`매일 알림 시간이 ${formatTimeKorean(state.reminderTime)}으로 저장되었습니다.`);
    };
    document.getElementById('input-daily-goal').onchange = (e) => {
      state.dailyGoal = Number(e.target.value) || 15;
      saveState();
      renderHome();
      showToast(`일일 목표가 ${state.dailyGoal}장으로 변경되었습니다.`);
    };
    document.getElementById('btn-enable-notif').onclick = requestNotificationPermission;
    document.getElementById('btn-test-notif').onclick = () => {
      if ('Notification' in window && Notification.permission === 'granted') {
        sendLocalNotification('🔔 테스트 알림 — LinguaCert Daily', '매일 오후 9시 복습 알림이 정상 작동합니다!');
        showToast('테스트 알림을 발송했습니다.');
      } else {
        requestNotificationPermission();
      }
    };
    document.getElementById('btn-download-ics').onclick = downloadDailyICS;
    document.getElementById('btn-export-progress').onclick = () => {
      const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `linguacert-backup-${todayKey()}.json`;
      a.click();
      showToast('학습 진도를 JSON 파일로 백업했습니다.');
    };
    document.getElementById('btn-reset-progress').onclick = () => {
      if (confirm('모든 SRS 복습 기록과 연속 학습일을 초기화할까요?')) {
        state = structuredClone(DEFAULT_STATE);
        saveState();
        currentCard = null;
        renderHome();
        renderSettings();
        showToast('학습 기록을 초기화했습니다.');
      }
    };

    renderHome();
    updateTimerUI();
    setInterval(checkDailyReminderTick, 30000);
  }

  document.addEventListener('DOMContentLoaded', init);
})();
