/*
 * 中西医结合出科考核（云端同步升级版）
 * 支持：手机号/学号+密码登录、本地历史进度迁移、跨设备续考同步、个人中心（成绩+错题本）、管理员后台。
 */
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const letters = ['A', 'B', 'C', 'D', 'E'];
  const STORAGE = 'integrative_clinical_exam_2026_v1';
  const PREFS = 'integrative_clinical_exam_prefs_v1';
  const MIGRATED_MAP = 'integrative_clinical_exam_migrated_v1';
  const TOTAL_TIME = 60 * 60 * 1000;
  const CLOUD = window.CLOUD_SERVICE;

  let currentUser = null;
  let currentProfile = null;
  let currentView = 'authView';

  let exam = null;
  let activeCloudSessionRow = null;
  let currentIndex = 0;
  let ticker = null;
  let syncTimer = null;
  let toastTimer = null;
  let confirmAction = null;
  let previewTextSize = 18;
  let reviewFilter = 'all';
  let reviewSource = null; // { title, items: [{index, type, text, options, user, correct, marked, explanation}] }
  let deferredInstallPrompt = null;

  // Profile & Admin cached datasets
  let myHistory = [];
  let myWrongQuestions = [];
  let myLoginLogs = [];
  let wrongPracticeState = {}; // id -> { mode: 'idle'|'practice'|'checked'|'explain', selected: [] }
  let adminSummary = null;
  let adminResetTarget = null;

  const store = {
    get(key) { try { return JSON.parse(localStorage.getItem(key)); } catch (_) { return null; } },
    set(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch (_) { /* private mode fallback */ } },
    remove(key) { try { localStorage.removeItem(key); } catch (_) { /* ignore */ } }
  };

  const clean = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));

  function formatDateTime(isoOrMs) {
    if (!isoOrMs) return '--';
    const d = new Date(isoOrMs);
    if (Number.isNaN(d.getTime())) return '--';
    return d.toLocaleString('zh-CN', { hour12: false });
  }

  function formatShortDate(isoOrMs) {
    if (!isoOrMs) return '--';
    const d = new Date(isoOrMs);
    if (Number.isNaN(d.getTime())) return '--';
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    return `${d.getFullYear()}-${m}-${day} ${hh}:${mm}`;
  }

  function randGen(seed) {
    let x = seed >>> 0;
    return () => {
      x ^= x << 13;
      x ^= x >>> 17;
      x ^= x << 5;
      return (x >>> 0) / 4294967296;
    };
  }

  function randomSeed() {
    try {
      const arr = new Uint32Array(1);
      crypto.getRandomValues(arr);
      return arr[0] || 1;
    } catch (_) {
      return (Date.now() ^ Math.floor(Math.random() * 0xffffffff)) >>> 0;
    }
  }

  function shuffle(a, rng) {
    const b = a.slice();
    for (let i = b.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [b[i], b[j]] = [b[j], b[i]];
    }
    return b;
  }

  function pickDifferent(topic, peers, prop, n, rng) {
    const filtered = shuffle(peers.filter((p) => p.id !== topic.id), rng);
    const out = [];
    const used = new Set([topic[prop]]);
    for (const p of filtered) {
      const val = String(p[prop]);
      if (!used.has(val)) {
        out.push(val);
        used.add(val);
      }
      if (out.length === n) break;
    }
    if (out.length < n) throw new Error('可用的干扰项不足：' + topic.name + ' / ' + prop);
    return out;
  }

  function formatAnswer(t, type, ti, peers, rng) {
    const symptom = t.clue, diagnosis = t.test, care = t.care, zheng = t.syndrome, tcm = t.tcm;
    let stem = '', options = [];
    function single(correct, wrong) { options = [{ text: correct, correct: true }, ...wrong.map((v) => ({ text: v, correct: false }))]; }
    function multi(correct, wrong) { options = [...correct.map((v) => ({ text: v, correct: true })), ...wrong.map((v) => ({ text: v, correct: false }))]; }
    const by = (p, n = 4) => pickDifferent(t, peers, p, n, rng);
    if (type === 'A1') {
      switch (ti) {
        case 0: stem = `关于“${t.name}”，下列哪项临床特征最具有提示意义？`; single(symptom, by('clue')); break;
        case 1: stem = `对临床怀疑“${t.name}”的患者，下列哪项检查或评估更有针对性？`; single(diagnosis, by('test')); break;
        case 2: stem = `“${t.name}”在明确诊断后，其合理处理原则是？`; single(care, by('care')); break;
        case 3: stem = `“${t.name}”患者中医辨证为“${zheng}”时，下列哪项治法较为契合？`; single(tcm, by('tcm')); break;
        default: stem = `下列有关“${t.name}”的疾病与临床表现对应关系，哪项最恰当？`; single(`${t.name}——${symptom}`, by('clue').map((v) => `${t.name}——${v}`));
      }
    } else if (type === 'A2') {
      const group = t.group;
      const role = group === 'pd' ? '患儿，6岁' : group === 'gy' ? '女性，32岁' : group === 'on' ? '患者，58岁' : group === 'em' ? '患者，56岁' : group === 'pr' ? '居民，48岁' : '患者，45岁';
      const lead = `${role}，就诊时可见：${symptom}。`;
      switch (ti) {
        case 0: stem = `${lead}结合上述关键表现，首先应重点考虑的诊断是？`; single(t.name, by('name')); break;
        case 1: stem = `${lead}临床初步考虑“${t.name}”，为进一步评估，宜重点选择？`; single(diagnosis, by('test')); break;
        case 2: stem = `${lead}经评估考虑“${t.name}”，下列处理较为恰当的是？`; single(care, by('care')); break;
        default: stem = `${lead}完成必要诊治后，中医辨证归为“${zheng}”，配合治疗的治法宜选？`; single(tcm, by('tcm'));
      }
    } else {
      if (ti === 0) {
        stem = `关于“${t.name}”的中西医结合诊疗认识，下列正确的有（多选）？`;
        const ct = [`临床典型线索可包括：${symptom}`, `针对性检查可考虑：${diagnosis}`, `规范处理可包括：${care}`];
        const others = by('test', 1).concat(by('care', 1));
        const wrong = [`可不经鉴别，直接以“${others[0]}”作为本病唯一确诊依据`, `所有患者均应不加评估地仅按“${others[1]}”处理`];
        multi(ct, wrong);
      } else {
        stem = `对“${t.name}”开展中西医结合管理时，下列说法合理的有（多选）？`;
        const ct = [`西医评估重视：${diagnosis}`, `辨证属于“${zheng}”时可考虑“${tcm}”`, `诊疗中需识别：${symptom}`];
        const others = by('name', 2);
        const wrong = [`明确本病后无需复评，可直接将“${others[0]}”的全部治疗方案照搬`, `仅凭“${others[1]}”诊断即可替代本病相关检查与临床评估`];
        multi(ct, wrong);
      }
    }
    const shuffled = shuffle(options, rng);
    if (shuffled.length !== 5) throw new Error('选项生成不完整：' + t.name);
    const answer = shuffled.map((o, i) => (o.correct ? i : -1)).filter((i) => i >= 0);
    const note = `核心知识点：${t.name}。典型表现：${symptom}；针对性评估：${diagnosis}；处理原则：${care}。中医辨证可见“${zheng}”，相应治法为“${tcm}”。中医干预应服从疾病严重程度评估，不替代急症救治或规范诊疗。`;
    return { id: `${t.id}:${type}:${ti}`, type, text: stem, options: shuffled.map((o) => o.text), answer, explanation: note };
  }

  // Deterministic question generator: same (department, seed) always reconstructs the exact 100 questions across devices
  function generateQuestionsFromSeed(department, seed) {
    if (!DEPARTMENTS[department]) throw new Error('未知科室：' + department);
    const rng = randGen(Number(seed) >>> 0);
    const peers = DEPARTMENTS[department].map((id) => QUESTION_TOPICS[id]);
    const buildPool = (type, n) => {
      const tcount = type === 'A1' ? 5 : type === 'A2' ? 4 : 2;
      const pool = [];
      for (const topic of peers) {
        for (let i = 0; i < tcount; i++) pool.push(formatAnswer(topic, type, i, peers, rng));
      }
      if (pool.length < n) throw new Error(`${department}题库不足：${pool.length}/${n}`);
      return shuffle(pool, rng).slice(0, n);
    };
    return [...buildPool('A1', 50), ...buildPool('A2', 30), ...buildPool('X', 20)];
  }

  function createExam(person, phone, department, version) {
    const seed = randomSeed();
    const qs = generateQuestionsFromSeed(department, seed);
    const startedAt = Date.now();
    return {
      ownerUserId: currentUser ? currentUser.id : null,
      cloudSessionId: null,
      cloudSyncedSubmit: false,
      cloudPendingSubmit: false,
      name: person,
      phone,
      department,
      version: String(version),
      seed,
      startedAt,
      deadline: startedAt + TOTAL_TIME,
      currentIndex: 0,
      questions: qs,
      answers: Array.from({ length: 100 }, () => []),
      marks: [],
      submitted: false,
      score: null,
      finishedAt: null,
      timedOut: false
    };
  }

  function reconstructExamFromCloud(row) {
    const qs = generateQuestionsFromSeed(row.department, row.seed);
    const rawAns = Array.isArray(row.answers_snapshot) ? row.answers_snapshot : [];
    const answers = Array.from({ length: 100 }, (_, i) => (Array.isArray(rawAns[i]) ? rawAns[i].map(Number) : []));
    return {
      ownerUserId: currentUser ? currentUser.id : null,
      cloudSessionId: row.id,
      cloudSyncedSubmit: row.status === 'submitted',
      cloudPendingSubmit: false,
      name: row.candidate_name || (currentProfile && currentProfile.full_name) || '学员',
      phone: row.candidate_phone || (currentProfile && (currentProfile.phone || currentProfile.login_id)) || '',
      department: row.department,
      version: String(row.version || 1),
      seed: Number(row.seed),
      startedAt: new Date(row.started_at).getTime(),
      deadline: new Date(row.deadline_at).getTime(),
      currentIndex: Math.max(0, Math.min(99, Number(row.current_index || 0))),
      questions: qs,
      answers,
      marks: Array.isArray(row.marks) ? row.marks.map(Number) : [],
      submitted: row.status === 'submitted',
      score: row.score != null ? Number(row.score) : null,
      finishedAt: row.finished_at ? new Date(row.finished_at).getTime() : null,
      timedOut: !!row.timed_out
    };
  }

  function saveExam() {
    if (!exam) return;
    exam.currentIndex = currentIndex;
    store.set(STORAGE, exam);
  }

  function answeredCount(targetExam) {
    const target = targetExam || exam;
    if (!target || !target.answers) return 0;
    return target.answers.reduce((n, a) => n + (a && a.length ? 1 : 0), 0);
  }

  function equal(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    const s = new Set(a);
    return b.every((x) => s.has(x));
  }

  function isCorrect(i, targetExam) {
    const target = targetExam || exam;
    return equal(target.answers[i], target.questions[i].answer);
  }

  function setSyncIndicator(state, text) {
    const el = $('syncIndicator');
    if (!el) return;
    el.className = 'sync-indicator' + (state ? ' ' + state : '');
    el.textContent = text;
  }

  function scheduleCloudProgressSync() {
    if (!exam || exam.submitted || !currentUser || !exam.cloudSessionId) return;
    setSyncIndicator('syncing', '☁️ 同步中...');
    clearTimeout(syncTimer);
    syncTimer = setTimeout(() => {
      flushCloudProgressSync();
    }, 1200);
  }

  async function flushCloudProgressSync() {
    clearTimeout(syncTimer);
    if (!exam || exam.submitted || !currentUser || !exam.cloudSessionId) return;
    try {
      await CLOUD.syncExamProgress(exam.cloudSessionId, exam, currentIndex);
      setSyncIndicator('', '☁️ 已云端同步');
    } catch (_) {
      setSyncIndicator('offline', '☁️ 离线暂存（恢复网络后自动同步）');
    }
  }

  function renderWatermark(visible) {
    const layers = document.querySelectorAll('[data-watermark-layer]');
    if (!layers.length) return;
    if (!visible || !exam) {
      layers.forEach((layer) => {
        layer.classList.add('hidden');
        layer.style.removeProperty('--watermark-image');
      });
      return;
    }
    const rawId = String(exam.phone || (currentProfile && currentProfile.login_id) || '');
    const digits = rawId.replace(/\D/g, '');
    const suffix = (digits.length >= 4 ? digits.slice(-4) : rawId.slice(-4)) || '';
    const label = suffix ? `${exam.name} ${suffix}` : String(exam.name || '');
    const fontSize = Math.min(20, 146 / Math.max(1, Array.from(label).reduce((n, c) => n + (/[\x00-\x7f]/.test(c) ? 0.56 : 1), 0)));
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="180" height="130" viewBox="0 0 180 130"><text x="90" y="65" text-anchor="middle" dominant-baseline="middle" transform="rotate(-20 90 65)" fill="#777385" fill-opacity="0.13" font-family="sans-serif" font-size="${fontSize}">${clean(label)}</text></svg>`;
    const bgUrl = `url("data:image/svg+xml,${encodeURIComponent(svg).replace(/'/g, '%27')}")`;
    layers.forEach((layer) => {
      layer.classList.remove('hidden');
      layer.style.setProperty('--watermark-image', bgUrl);
    });
  }

  function showView(id) {
    currentView = id;
    const views = ['authView', 'setupView', 'examView', 'resultView', 'profileView', 'adminView'];
    views.forEach((v) => $(v).classList.toggle('hidden', v !== id));

    const showMainTabs = Boolean(currentUser) && ['setupView', 'profileView', 'adminView'].includes(id);
    $('appTabs').classList.toggle('hidden', !showMainTabs);
    document.querySelectorAll('.app-tab').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.appTab === id);
    });

    $('app').classList.toggle('wide-mode', id === 'adminView');
    renderWatermark(id === 'examView' || id === 'resultView');
  }

  function showToast(message) {
    const node = $('toast');
    node.textContent = message;
    node.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => node.classList.add('hidden'), 2400);
  }

  function revealOverlay(id) { $(id).classList.remove('hidden'); }
  function hideOverlay(id) { $(id).classList.add('hidden'); }
  function hideAllOverlays() { document.querySelectorAll('.overlay').forEach((el) => el.classList.add('hidden')); }

  function populateDepartmentSelects() {
    const deptNames = Object.keys(DEPARTMENTS);
    ['regDepartment', 'profDept', 'wrongDeptFilter'].forEach((id) => {
      const sel = $(id);
      if (!sel || sel.options.length > 2) return;
      deptNames.forEach((name) => sel.add(new Option(name, name)));
    });
    const mainSelect = $('department');
    if (mainSelect && mainSelect.options.length < 2) {
      deptNames.forEach((name) => mainSelect.add(new Option(name, name)));
    }
  }

  /* ===================== AUTH & MIGRATION ===================== */

  function getMigratedKeysForUser(userId) {
    const map = store.get(MIGRATED_MAP) || {};
    return new Set(Array.isArray(map[userId]) ? map[userId] : []);
  }

  function markKeyMigrated(userId, clientKey) {
    const map = store.get(MIGRATED_MAP) || {};
    const list = Array.isArray(map[userId]) ? map[userId] : [];
    if (!list.includes(clientKey)) list.push(clientKey);
    map[userId] = list;
    store.set(MIGRATED_MAP, map);
  }

  function getLegacyLocalExamForMigration() {
    const prev = store.get(STORAGE);
    if (!prev || !Array.isArray(prev.questions) || prev.questions.length !== 100) return null;
    if (prev.ownerUserId && currentUser && prev.ownerUserId !== currentUser.id) return null;
    if (prev.cloudSessionId && prev.cloudSyncedSubmit) return null;
    if (prev.cloudSessionId && !prev.submitted) return null;
    if (currentUser) {
      const migrated = getMigratedKeysForUser(currentUser.id);
      if (migrated.has(CLOUD.makeClientExamKey(prev))) return null;
    }
    return prev;
  }

  function showAuthScreen() {
    stopTicker();
    hideAllOverlays();
    currentUser = null;
    currentProfile = null;
    activeCloudSessionRow = null;
    $('adminNavTab').classList.add('hidden');

    const prefs = store.get(PREFS);
    const prevExam = store.get(STORAGE);
    const notice = $('authLegacyNotice');

    if (prefs || (prevExam && prevExam.questions && !prevExam.cloudSessionId)) {
      if (prefs && prefs.name && !$('regFullName').value) $('regFullName').value = prefs.name;
      if (prefs && prefs.phone) {
        const cleanDigits = String(prefs.phone).replace(/[^0-9a-zA-Z_-]/g, '');
        if (!$('regLoginId').value && cleanDigits.length >= 4) $('regLoginId').value = cleanDigits;
        if (!$('regPhone').value) $('regPhone').value = prefs.phone;
        if (!$('loginIdInput').value && cleanDigits.length >= 4) $('loginIdInput').value = cleanDigits;
      }
      if (prefs && prefs.department && DEPARTMENTS[prefs.department]) {
        $('regDepartment').value = prefs.department;
      }
      notice.textContent = '检测到本机已有旧版考生信息或答题记录，注册/登录后可一键同步到云端，换手机也能继续保留！';
      notice.classList.remove('hidden');
    } else {
      notice.classList.add('hidden');
    }

    showView('authView');
  }

  function switchAuthTab(tab) {
    document.querySelectorAll('[data-auth-tab]').forEach((btn) => {
      const active = btn.dataset.authTab === tab;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    });
    $('loginForm').classList.toggle('hidden', tab !== 'login');
    $('registerForm').classList.toggle('hidden', tab !== 'register');
    $('loginError').classList.add('hidden');
    $('registerError').classList.add('hidden');
  }

  function setFormError(id, msg) {
    const el = $(id);
    if (!msg) {
      el.classList.add('hidden');
      el.textContent = '';
    } else {
      el.textContent = msg;
      el.classList.remove('hidden');
    }
  }

  async function onAuthenticated(user, profile) {
    currentUser = user;
    currentProfile = profile;
    updateUserUI();

    // Check local exam ownership isolation (for shared devices)
    const cached = store.get(STORAGE);
    if (cached && cached.ownerUserId && cached.ownerUserId !== user.id) {
      exam = null;
    } else if (cached && cached.questions && cached.questions.length === 100) {
      exam = cached;
    } else {
      exam = null;
    }

    showView('setupView');
    await refreshSetupCloudState();
  }

  function updateUserUI() {
    if (!currentProfile) return;
    const isAdmin = currentProfile.role === 'admin';
    $('userAvatar').textContent = (currentProfile.full_name || '学').slice(0, 1);
    $('bannerUserName').textContent = currentProfile.full_name || '学员';
    $('bannerUserSub').textContent = `账号：${currentProfile.login_id}${currentProfile.default_department ? ' · ' + currentProfile.default_department : ''}`;
    $('bannerRoleBadge').classList.toggle('hidden', !isAdmin);
    $('adminNavTab').classList.toggle('hidden', !isAdmin);

    // Pre-fill exam setup form from profile (or local prefs fallback)
    const prefs = store.get(PREFS) || {};
    $('personName').value = currentProfile.full_name || prefs.name || '';
    $('personPhone').value = currentProfile.phone || currentProfile.login_id || prefs.phone || '';
    const defaultDept = currentProfile.default_department || prefs.department || '';
    if (DEPARTMENTS[defaultDept]) $('department').value = defaultDept;
    const ver = String(currentProfile.default_version || prefs.version || '1');
    document.querySelectorAll('input[name=version]').forEach((el) => { el.checked = (el.value === ver); });
    syncDepartmentQuickSelect();
  }

  async function refreshSetupCloudState() {
    if (!currentUser) return;

    // 1. Check offline pending submission retry
    const hasPending = Boolean(exam && exam.ownerUserId === currentUser.id && exam.submitted && exam.cloudPendingSubmit);
    $('pendingSyncCard').classList.toggle('hidden', !hasPending);
    if (hasPending && navigator.onLine) {
      retryPendingSubmit(true);
    }

    // 2. Check legacy local exam migration banner
    const legacy = getLegacyLocalExamForMigration();
    if (legacy && !hasPending) {
      const count = answeredCount(legacy);
      const statusText = legacy.submitted
        ? `已交卷（${legacy.score != null ? legacy.score : '--'} 分）`
        : `未完成（已答 ${count}/100 题）`;
      $('migrationDesc').textContent = `${legacy.department}出科考核 ${legacy.version} · ${statusText}。同步后可在“个人中心”永久查看并在其他手机继续学习。`;
      $('migrationCard').classList.remove('hidden');
    } else {
      $('migrationCard').classList.add('hidden');
    }

    // 3. Check cloud in-progress exam (cross-device resume!)
    try {
      const cloudActive = await CLOUD.loadActiveCloudExam(currentUser.id);
      activeCloudSessionRow = null;
      if (cloudActive) {
        const deadlineMs = new Date(cloudActive.deadline_at).getTime();
        if (Date.now() >= deadlineMs) {
          // Auto-finalize expired cloud exam so student doesn't lose score
          const expiredExam = reconstructExamFromCloud(cloudActive);
          expiredExam.submitted = true;
          expiredExam.timedOut = true;
          expiredExam.finishedAt = deadlineMs;
          const breakdown = CLOUD.computeExamBreakdown(expiredExam);
          expiredExam.score = breakdown.score;
          await CLOUD.submitCloudExam(currentUser.id, expiredExam, 'web');
          showToast(`上次云端未交卷考试（${expiredExam.department}）已到时，系统已自动结算：${expiredExam.score} 分`);
        } else {
          activeCloudSessionRow = cloudActive;
          const remainMin = Math.max(1, Math.ceil((deadlineMs - Date.now()) / 60000));
          $('cloudResumeTitle').textContent = `${cloudActive.department}出科考核 ${cloudActive.version}`;
          $('cloudResumeSub').textContent = `已作答 ${cloudActive.answered_count || 0} / 100 题 · 剩余约 ${remainMin} 分钟 · 上次保存 ${formatShortDate(cloudActive.updated_at)}`;
          $('cloudResumeTime').textContent = `剩余 ${remainMin} 分钟`;
          $('cloudResumeCard').classList.remove('hidden');
        }
      }
      if (!activeCloudSessionRow) {
        $('cloudResumeCard').classList.add('hidden');
      }
    } catch (err) {
      console.warn('loadActiveCloudExam failed:', err.message);
      $('cloudResumeCard').classList.add('hidden');
    }

    // Show local resume button only if no cloud card and local unfinished exam belongs to current user
    const showLocalResume = Boolean(!activeCloudSessionRow && exam && !exam.submitted && (!exam.ownerUserId || exam.ownerUserId === currentUser.id));
    $('resumeBtn').classList.toggle('hidden', !showLocalResume);
  }

  async function retryPendingSubmit(silent) {
    if (!currentUser || !exam || !exam.submitted || !exam.cloudPendingSubmit) return;
    try {
      const res = await CLOUD.submitCloudExam(currentUser.id, exam, 'web');
      exam.cloudSessionId = res.sessionId;
      exam.cloudSyncedSubmit = true;
      exam.cloudPendingSubmit = false;
      saveExam();
      $('pendingSyncCard').classList.add('hidden');
      showToast('暂存的考试成绩已成功同步到云端');
    } catch (err) {
      if (!silent) showToast('补传失败：' + err.message);
    }
  }

  async function handleLegacyMigration() {
    const legacy = getLegacyLocalExamForMigration();
    if (!legacy || !currentUser) return;
    const btn = $('migrateNowBtn');
    btn.disabled = true;
    btn.textContent = '同步中...';
    try {
      const result = await CLOUD.migrateLocalExam(currentUser.id, legacy);
      markKeyMigrated(currentUser.id, CLOUD.makeClientExamKey(legacy));
      legacy.ownerUserId = currentUser.id;
      legacy.cloudSessionId = result.sessionId;
      if (result.status === 'submitted') {
        legacy.submitted = true;
        legacy.cloudSyncedSubmit = true;
        legacy.cloudPendingSubmit = false;
      }
      store.set(STORAGE, legacy);
      exam = legacy;
      $('migrationCard').classList.add('hidden');
      showToast(result.alreadyExists ? '该记录已在云端存在' : '本机历史记录已成功同步到云端！');
      await refreshSetupCloudState();
    } catch (err) {
      showToast('同步失败：' + err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = '同步到云端';
    }
  }

  async function handleLogout() {
    if (exam && !exam.submitted) {
      await flushCloudProgressSync();
    }
    try {
      await CLOUD.signOut();
    } catch (err) {
      console.warn('signOut warning:', err.message);
    }
    // Clear user-owned local exam cache on sign out for shared-device privacy
    const cached = store.get(STORAGE);
    if (cached && currentUser && cached.ownerUserId === currentUser.id) {
      store.remove(STORAGE);
    }
    exam = null;
    myHistory = [];
    myWrongQuestions = [];
    myLoginLogs = [];
    adminSummary = null;
    showAuthScreen();
    showToast('已安全退出登录');
  }

  /* ===================== EXAM FLOW ===================== */

  function updateTimer() {
    if (!exam || exam.submitted) return;
    const left = Math.max(0, exam.deadline - Date.now());
    const sec = Math.ceil(left / 1000);
    const mm = String(Math.floor(sec / 60)).padStart(2, '0');
    const ss = String(sec % 60).padStart(2, '0');
    $('countdown').textContent = `${mm}:${ss}`;
    $('countdown').classList.toggle('urgent', sec <= 300);
    if (left <= 0) submitFinal(true);
  }

  function startTicker() {
    if (ticker) clearInterval(ticker);
    updateTimer();
    ticker = setInterval(updateTimer, 500);
  }

  function stopTicker() {
    if (ticker) clearInterval(ticker);
    ticker = null;
  }

  function drawExam() {
    showView('examView');
    $('examTitle').textContent = `${exam.department}出科考核 ${exam.version}`;
    $('candidateLabel').textContent = `${exam.name}  ${exam.phone}`;
    setSyncIndicator(exam.cloudSessionId ? '' : 'offline', exam.cloudSessionId ? '☁️ 已云端同步' : '☁️ 本地暂存');
    renderQuestion();
    startTicker();
  }

  function renderQuestion() {
    if (!exam || exam.submitted) return;
    const q = exam.questions[currentIndex];
    $('questionHeader').textContent = `${currentIndex + 1}/100.【${q.type}型题】 题干：`;
    $('questionText').textContent = q.text;
    $('progressFill').style.width = `${currentIndex + 1}%`;
    const all = exam.answers[currentIndex] || [];
    $('optionsList').innerHTML = q.options.map((v, i) => `
      <button type="button" class="option ${q.type === 'X' ? 'multi' : ''} ${all.includes(i) ? 'is-selected' : ''}" data-option="${i}" aria-pressed="${all.includes(i)}">
        <span class="radio" aria-hidden="true"></span><span class="optext">${letters[i]}. ${clean(v)}</span>
      </button>`).join('');
    $('miniNote').textContent = q.type === 'X' ? 'X 型题为多项选择题（须选全且不多选）' : '';
    $('prevBtn').disabled = (currentIndex === 0);
    $('nextBtn').textContent = (currentIndex === 99 ? '最后一题' : '下一题');
    $('markText').textContent = exam.marks.includes(currentIndex) ? '已标记' : '标记';
    $('markBtn').classList.toggle('is-marked', exam.marks.includes(currentIndex));
    $('questionScroll').scrollTop = 0;
  }

  function handleOption(i) {
    const q = exam.questions[currentIndex];
    const current = exam.answers[currentIndex] || [];
    if (q.type === 'X') {
      const s = new Set(current);
      if (s.has(i)) s.delete(i);
      else s.add(i);
      exam.answers[currentIndex] = Array.from(s).sort((a, b) => a - b);
    } else {
      exam.answers[currentIndex] = [i];
    }
    saveExam();
    renderSelection();
    scheduleCloudProgressSync();
  }

  function renderSelection() {
    const answer = exam.answers[currentIndex] || [];
    document.querySelectorAll('.option').forEach((el, i) => {
      el.classList.toggle('is-selected', answer.includes(i));
      el.setAttribute('aria-pressed', String(answer.includes(i)));
    });
  }

  function moveTo(i) {
    if (!exam || exam.submitted) return;
    currentIndex = Math.max(0, Math.min(99, i));
    saveExam();
    renderQuestion();
    scheduleCloudProgressSync();
  }

  function buildCards() {
    const answered = answeredCount();
    $('cardInfo').textContent = `已答 ${answered} / 100　　未答 ${100 - answered}　　已标记 ${exam.marks.length}`;
    const sections = [['A1型题（单选）', 0, 50], ['A2型题（单选）', 50, 80], ['X型题（多选）', 80, 100]];
    $('cardSections').innerHTML = sections.map(([title, start, end]) => `
      <section class="card-section"><h4>${title}　${start + 1}—${end}</h4><div class="card-grid">
      ${Array.from({ length: end - start }, (_, j) => {
        const idx = start + j;
        return `<button class="card-num ${exam.answers[idx].length ? 'answered' : ''} ${exam.marks.includes(idx) ? 'flagged' : ''} ${currentIndex === idx ? 'current' : ''}" data-goto="${idx}">${idx + 1}</button>`;
      }).join('')}
      </div></section>`).join('');
  }

  function openConfirm() {
    hideOverlay('cardOverlay');
    $('confirmTitle').textContent = '确认交卷？';
    const count = answeredCount();
    $('confirmDetail').textContent = `本次${exam.department}出科考核 ${exam.version} 共 100 题，已作答 ${count} 题，未作答 ${100 - count} 题。交卷后不能修改答案，成绩与错题将自动保存到云端，确认提交吗？`;
    $('cancelSubmit').textContent = '继续答题';
    $('confirmSubmit').textContent = '确认交卷';
    confirmAction = () => submitFinal(false);
    revealOverlay('confirmOverlay');
  }

  async function submitFinal(timedOut) {
    if (!exam || exam.submitted) return;
    clearTimeout(syncTimer);
    hideAllOverlays();
    stopTicker();

    exam.submitted = true;
    exam.timedOut = !!timedOut;
    exam.finishedAt = Date.now();
    exam.score = exam.questions.reduce((s, q, i) => s + (isCorrect(i) ? 1 : 0), 0);
    exam.cloudSyncedSubmit = false;
    exam.cloudPendingSubmit = true;
    saveExam();

    showResult();
    if (timedOut) showToast('考试时间结束，已自动交卷');

    const syncBadge = $('resultSyncBadge');
    syncBadge.textContent = '☁️ 正在上传成绩、答题明细与错题到云端...';

    if (currentUser) {
      try {
        const res = await CLOUD.submitCloudExam(currentUser.id, exam, 'web');
        exam.cloudSessionId = res.sessionId;
        exam.cloudSyncedSubmit = true;
        exam.cloudPendingSubmit = false;
        saveExam();
        activeCloudSessionRow = null;
        syncBadge.textContent = res.wrongCount > 0
          ? `☁️ 已同步至云端 · 新增/更新 ${res.wrongCount} 道错题到错题本`
          : '☁️ 成绩与答题记录已同步至云端';
      } catch (err) {
        syncBadge.textContent = '⚠️ 网络波动，成绩已保存在本机，返回首页可一键补传';
        showToast('云端上传暂失败，已在本地安全保留：' + err.message);
      }
    }
  }

  function showResult() {
    stopTicker();
    showView('resultView');
    $('resultScore').textContent = exam.score;
    $('resultMeta').innerHTML = `
      <div><b>姓名：</b>${clean(exam.name)}　<b>账号/电话：</b>${clean(exam.phone)}</div>
      <div><b>科目：</b>${clean(exam.department)}出科考核 ${clean(exam.version)}</div>
      <div><b>答题：</b>${answeredCount()} / 100　　<b>交卷方式：</b>${exam.timedOut ? '倒计时结束' : '主动交卷'}</div>
      <div><b>结束时间：</b>${formatDateTime(exam.finishedAt)}</div>`;
    $('resultStats').innerHTML = [['A1型题', 0, 50], ['A2型题', 50, 80], ['X型题', 80, 100]].map(([label, a, b]) => {
      const score = Array.from({ length: b - a }, (_, j) => isCorrect(a + j)).filter(Boolean).length;
      return `<div><b>${score}<small style="font-size:13px">/${b - a}</small></b><span>${label}</span></div>`;
    }).join('');
  }

  function openReviewModal(title, items) {
    reviewSource = { title, items };
    reviewFilter = 'all';
    $('reviewSheetTitle').textContent = title || '试题解析';
    document.querySelectorAll('[data-filter]').forEach((b) => b.classList.toggle('filter-selected', b.dataset.filter === 'all'));
    drawReview();
    revealOverlay('reviewOverlay');
  }

  function buildReviewItemsFromCurrentExam() {
    const markSet = new Set(exam.marks || []);
    return exam.questions.map((q, i) => ({
      index: i,
      type: q.type,
      text: q.text,
      options: q.options,
      user: exam.answers[i] || [],
      correct: q.answer,
      marked: markSet.has(i),
      explanation: q.explanation
    }));
  }

  function drawReview() {
    if (!reviewSource) return;
    const filtered = reviewSource.items.filter((item) => {
      const ok = equal(item.user, item.correct);
      if (reviewFilter === 'wrong') return !ok;
      if (reviewFilter === 'marked') return item.marked;
      return true;
    });

    $('reviewContent').innerHTML = filtered.map((item) => {
      const ok = equal(item.user, item.correct);
      const typeStatus = !item.user.length ? '未作答' : ok ? '正确' : '错误';
      return `<section class="review-item">
        <h4>${item.index + 1}.【${clean(item.type)}型题】${clean(item.text)} <span style="color:${typeStatus === '正确' ? '#16a16b' : '#d3444a'}">（${typeStatus}）</span></h4>
        ${item.options.map((op, j) => `<div class="review-option ${item.correct.includes(j) ? 'correct' : ''} ${item.user.includes(j) && !item.correct.includes(j) ? 'user-wrong' : ''}">${letters[j]}. ${clean(op)} ${item.correct.includes(j) ? '✓ 正确答案' : ''} ${item.user.includes(j) ? '［我的选择］' : ''}</div>`).join('')}
        <div class="review-bottom">
          <div><b>正确答案：</b>${item.correct.map((j) => letters[j]).join('、')}　<b>我的答案：</b>${item.user.length ? item.user.map((j) => letters[j]).join('、') : '未作答'}</div>
          <div>${clean(item.explanation)}</div>
        </div>
      </section>`;
    }).join('') || '<p style="text-align:center;color:#9098a4;margin:30px 0">暂无相应试题</p>';
  }

  function syncDepartmentQuickSelect() {
    const val = $('department').value;
    document.querySelectorAll('input[name=deptQuick]').forEach((el) => { el.checked = (el.value === val); });
  }

  function validateInputs() {
    const person = $('personName').value.trim();
    const phone = $('personPhone').value.trim();
    const dept = $('department').value;
    const version = document.querySelector('input[name=version]:checked').value;
    if (!person) { showToast('请先填写姓名'); $('personName').focus(); return null; }
    if (!phone || phone.length < 4) { showToast('请填写有效的手机号或学号'); $('personPhone').focus(); return null; }
    if (!DEPARTMENTS[dept]) { showToast('请选择考试科室'); $('department').focus(); return null; }
    return { person, phone, dept, version };
  }

  async function startNewExam(values) {
    const startBtn = $('startBtn');
    startBtn.disabled = true;
    startBtn.textContent = '正在组卷并同步云端...';
    try {
      exam = createExam(values.person, values.phone, values.dept, values.version);
      currentIndex = 0;
      store.set(PREFS, { name: values.person, phone: values.phone, department: values.dept, version: values.version });

      if (currentUser) {
        try {
          await CLOUD.abandonOtherActiveExams(currentUser.id);
          const created = await CLOUD.createCloudExam(currentUser.id, exam, 'web');
          exam.cloudSessionId = created.id;
          // Save preferred department silently to profile
          CLOUD.updateProfile(currentUser.id, {
            default_department: values.dept,
            default_version: Number(values.version)
          }).then((p) => { currentProfile = p; updateUserUI(); }).catch(() => {});
        } catch (cloudErr) {
          console.warn('Cloud exam init fallback to local:', cloudErr.message);
          showToast('云端建卷暂时不可用，已先在本地开考');
        }
      }

      activeCloudSessionRow = null;
      saveExam();
      $('resumeBtn').classList.add('hidden');
      $('cloudResumeCard').classList.add('hidden');
      drawExam();
    } catch (err) {
      showToast('组卷失败：' + err.message);
      console.error(err);
    } finally {
      startBtn.disabled = false;
      startBtn.textContent = '进入考试 →';
    }
  }

  async function startFromForm(ev) {
    if (ev) ev.preventDefault();
    const values = validateInputs();
    if (!values) return;
    if ((exam && !exam.submitted) || activeCloudSessionRow) {
      const yes = window.confirm('当前有一份未完成的考卷，开始新试卷将结束原未完成考卷。确定重新开考吗？');
      if (!yes) return;
    }
    await startNewExam(values);
  }

  async function returnSetup() {
    if (exam && !exam.submitted) {
      await flushCloudProgressSync();
    }
    stopTicker();
    hideAllOverlays();
    showView('setupView');
    await refreshSetupCloudState();
  }

  function saveResultFile() {
    if (!exam || !exam.submitted) return;
    const lines = [
      '中西医结合出科考核',
      `姓名：${exam.name}`,
      `账号/电话：${exam.phone}`,
      `科室：${exam.department}出科考核 ${exam.version}`,
      `分数：${exam.score}/100`,
      `已答：${answeredCount()}/100`,
      `考试结束时间：${formatDateTime(exam.finishedAt)}`,
      '题目序号 | 题型 | 我的答案 | 正确答案 | 判定'
    ];
    exam.questions.forEach((q, i) => {
      const ans = (exam.answers[i] || []).map((n) => letters[n]).join('') || '未答';
      const correct = q.answer.map((n) => letters[n]).join('');
      lines.push(`${i + 1} | ${q.type} | ${ans} | ${correct} | ${isCorrect(i) ? '正确' : '错误'}`);
    });
    lines.push('仅供本人复习；不可作为真实考试成绩证明。');
    const blob = new Blob(['\ufeff' + lines.join('\n')], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${exam.department}出科考核${exam.version}_模拟成绩.txt`;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 3000);
  }

  /* ===================== PERSONAL CENTER ===================== */

  async function openProfileView(initialTab) {
    if (!currentUser) { showAuthScreen(); return; }
    showView('profileView');
    if (initialTab) switchProfileTab(initialTab);
    await loadProfileData();
  }

  function switchProfileTab(tab) {
    document.querySelectorAll('[data-profile-tab]').forEach((b) => b.classList.toggle('active', b.dataset.profileTab === tab));
    $('profileTabHistory').classList.toggle('hidden', tab !== 'history');
    $('profileTabWrong').classList.toggle('hidden', tab !== 'wrong');
    $('profileTabAccount').classList.toggle('hidden', tab !== 'account');
  }

  async function loadProfileData() {
    if (!currentUser) return;
    $('profileHeaderSub').textContent = `${currentProfile.full_name}（${currentProfile.login_id}）`;
    fillProfileEditForm();

    try {
      const [history, wrongs, logs] = await Promise.all([
        CLOUD.fetchExamHistory(currentUser.id),
        CLOUD.fetchWrongQuestions(currentUser.id),
        CLOUD.fetchMyLoginLogs(currentUser.id, 15)
      ]);
      myHistory = history;
      myWrongQuestions = wrongs;
      myLoginLogs = logs;

      renderProfileKpis();
      renderHistoryList();
      renderWrongList();
      renderMyLoginLogs();
    } catch (err) {
      showToast('加载个人数据失败：' + err.message);
    }
  }

  function fillProfileEditForm() {
    if (!currentProfile) return;
    $('profLoginId').value = currentProfile.login_id || '';
    $('profFullName').value = currentProfile.full_name || '';
    $('profPhone').value = currentProfile.phone || '';
    $('profStudentNo').value = currentProfile.student_no || '';
    $('profDept').value = DEPARTMENTS[currentProfile.default_department] ? currentProfile.default_department : '';
  }

  function renderProfileKpis() {
    const count = myHistory.length;
    const scores = myHistory.map((h) => Number(h.score)).filter((n) => Number.isFinite(n));
    const avg = scores.length ? (scores.reduce((a, b) => a + b, 0) / scores.length).toFixed(1) : '--';
    const best = scores.length ? Math.max(...scores) : '--';
    const unmastered = myWrongQuestions.filter((w) => !w.mastered).length;

    $('kpiMyExams').textContent = String(count);
    $('kpiMyAvg').textContent = String(avg);
    $('kpiMyBest').textContent = String(best);
    $('kpiMyWrong').textContent = String(unmastered);
  }

  function renderHistoryList() {
    const container = $('historyList');
    if (!myHistory.length) {
      container.innerHTML = '<div class="empty-state">暂无云端交卷记录，完成一场模拟考试后会自动保存在这里。</div>';
      return;
    }
    container.innerHTML = myHistory.map((h) => {
      const score = h.score != null ? Number(h.score) : 0;
      const failClass = score < 60 ? 'fail' : '';
      const srcTag = h.source === 'local_migration' ? '<span class="source-tag">本机迁移</span>' : '';
      return `<article class="history-card">
        <div class="history-main">
          <div class="history-title">${clean(h.department)}出科考核 ${clean(h.version)} ${srcTag}</div>
          <div class="history-sub">
            A1: ${h.a1_score ?? '--'}/50 · A2: ${h.a2_score ?? '--'}/30 · X: ${h.x_score ?? '--'}/20<br/>
            已答 ${h.answered_count ?? '--'}/100 · ${formatShortDate(h.finished_at || h.started_at)}
          </div>
        </div>
        <div class="history-score-col">
          <div class="score-pill ${failClass}">${score}<small>分</small></div>
          <button type="button" class="mini-ghost-btn" data-review-session="${h.id}" data-review-title="${clean(h.department)}出科考核 ${clean(h.version)}">查看解析</button>
        </div>
      </article>`;
    }).join('');
  }

  async function openCloudSessionReview(sessionId, title) {
    showToast('正在加载考卷解析...');
    try {
      const rows = await CLOUD.fetchSessionAnswers(sessionId);
      if (!rows.length) {
        showToast('该场考试暂无逐题明细记录');
        return;
      }
      const items = rows.map((r) => ({
        index: Number(r.question_index),
        type: r.question_type,
        text: r.question_text,
        options: Array.isArray(r.options) ? r.options : [],
        user: Array.isArray(r.selected_options) ? r.selected_options.map(Number) : [],
        correct: Array.isArray(r.correct_options) ? r.correct_options.map(Number) : [],
        marked: !!r.is_marked,
        explanation: r.explanation || ''
      }));
      openReviewModal(title + ' · 考卷解析', items);
    } catch (err) {
      showToast('加载考卷解析失败：' + err.message);
    }
  }

  function renderWrongList() {
    const dept = $('wrongDeptFilter').value;
    const type = $('wrongTypeFilter').value;
    const status = $('wrongStatusFilter').value;

    const filtered = myWrongQuestions.filter((w) => {
      if (dept && w.department !== dept) return false;
      if (type && w.question_type !== type) return false;
      if (status === 'unmastered' && w.mastered) return false;
      if (status === 'mastered' && !w.mastered) return false;
      return true;
    });

    const unmasteredTotal = myWrongQuestions.filter((w) => !w.mastered).length;
    const masteredTotal = myWrongQuestions.length - unmasteredTotal;
    $('wrongSummaryLine').textContent = `共 ${myWrongQuestions.length} 道错题（待攻克 ${unmasteredTotal} · 已掌握 ${masteredTotal}），当前筛选显示 ${filtered.length} 道`;

    const container = $('wrongList');
    if (!filtered.length) {
      container.innerHTML = '<div class="empty-state">当前筛选条件下暂无错题，继续保持！</div>';
      return;
    }

    container.innerHTML = filtered.map((w) => {
      const st = wrongPracticeState[w.id] || { mode: 'idle', selected: [] };
      const options = Array.isArray(w.options) ? w.options : [];
      const correct = Array.isArray(w.correct_options) ? w.correct_options.map(Number) : [];
      const lastWrong = Array.isArray(w.last_selected_options) ? w.last_selected_options.map(Number) : [];
      const isChecked = st.mode === 'checked';
      const isPractice = st.mode === 'practice';
      const isExplain = st.mode === 'explain';
      const practiceCorrect = isChecked && equal(st.selected, correct);

      let optionsHtml = '';
      if (isPractice || isChecked || isExplain) {
        optionsHtml = `<div class="wrong-options">${options.map((op, idx) => {
          let cls = 'wrong-opt';
          if (isPractice) {
            cls += ' clickable' + (st.selected.includes(idx) ? ' selected' : '');
          } else if (isChecked) {
            if (correct.includes(idx)) cls += ' correct';
            else if (st.selected.includes(idx)) cls += ' wrong';
          } else if (isExplain) {
            if (correct.includes(idx)) cls += ' correct';
            else if (lastWrong.includes(idx)) cls += ' wrong';
          }
          const badge = (isChecked || isExplain) && correct.includes(idx) ? ' ✓' : '';
          return `<button type="button" class="${cls}" ${isPractice ? `data-wrong-opt="${w.id}:${idx}"` : 'disabled'}>${letters[idx]}. ${clean(op)}${badge}</button>`;
        }).join('')}</div>`;
      }

      let explainHtml = '';
      if (isChecked || isExplain) {
        const resultLine = isChecked
          ? `<div style="margin-bottom:6px;font-weight:650;color:${practiceCorrect ? '#148252' : '#c92a2a'}">${practiceCorrect ? '✓ 回答正确！可以标记为已掌握' : '✗ 回答有误，请核对下方解析'}</div>`
          : `<div style="margin-bottom:4px"><b>上次错选：</b>${lastWrong.length ? lastWrong.map((j) => letters[j]).join('、') : '未记录'}</div>`;
        explainHtml = `<div class="wrong-explain">
          ${resultLine}
          <div><b>正确答案：</b>${correct.map((j) => letters[j]).join('、')}</div>
          <div style="margin-top:4px">${clean(w.explanation || '暂无解析')}</div>
        </div>`;
      }

      return `<article class="wrong-card ${w.mastered ? 'is-mastered' : ''}">
        <div class="wrong-meta">
          <div class="wrong-tags">
            <span class="tag-chip">${clean(w.department)}</span>
            <span class="tag-chip">${clean(w.question_type)}型</span>
            <span class="tag-chip danger">错 ${w.wrong_count} 次</span>
            ${w.mastered ? '<span class="tag-chip success">已掌握</span>' : ''}
          </div>
          <small style="color:#8592a6;font-size:11px">${formatShortDate(w.last_wrong_at)}</small>
        </div>
        <p class="wrong-stem">${clean(w.question_text)}</p>
        ${optionsHtml}
        ${explainHtml}
        <div class="wrong-actions">
          ${isPractice
            ? `<button type="button" class="mini-primary-btn" data-wrong-check="${w.id}">核对答案</button>
               <button type="button" class="mini-ghost-btn" data-wrong-cancel="${w.id}">取消</button>`
            : `<button type="button" class="mini-primary-btn" data-wrong-practice="${w.id}">重新作答</button>
               <button type="button" class="mini-ghost-btn" data-wrong-explain="${w.id}">${isExplain ? '收起解析' : '查看解析'}</button>`
          }
          <button type="button" class="mini-ghost-btn" data-wrong-master="${w.id}" data-master-next="${w.mastered ? '0' : '1'}">${w.mastered ? '移回待攻克' : '标为已掌握'}</button>
          <button type="button" class="mini-danger-btn" data-wrong-delete="${w.id}">移除</button>
        </div>
      </article>`;
    }).join('');
  }

  function renderMyLoginLogs() {
    const el = $('myLoginLogsList');
    if (!myLoginLogs.length) {
      el.innerHTML = '<div style="color:#8592a6;font-size:13px">暂无登录记录</div>';
      return;
    }
    const eventLabel = { register: '注册并登录', login: '账号登录', session_resume: '恢复会话' };
    el.innerHTML = myLoginLogs.map((l) => `
      <div class="mini-log-item">
        <div>
          <strong>${clean(eventLabel[l.event_type] || l.event_type)}</strong>
          <small>${clean(l.device_label || '未知设备')}</small>
        </div>
        <div class="mini-log-time">${formatShortDate(l.logged_in_at)}</div>
      </div>`).join('');
  }

  /* ===================== ADMIN DASHBOARD ===================== */

  async function openAdminView() {
    if (!currentProfile || currentProfile.role !== 'admin') {
      showToast('仅管理员可访问管理后台');
      return;
    }
    showView('adminView');
    await loadAdminDashboard();
  }

  function switchAdminTab(tab) {
    document.querySelectorAll('[data-admin-tab]').forEach((b) => b.classList.toggle('active', b.dataset.adminTab === tab));
    $('adminTabUsers').classList.toggle('hidden', tab !== 'users');
    $('adminTabStats').classList.toggle('hidden', tab !== 'stats');
    $('adminTabLogins').classList.toggle('hidden', tab !== 'logins');
    $('adminTabSecurity').classList.toggle('hidden', tab !== 'security');
  }

  async function loadAdminDashboard() {
    const btn = $('adminRefreshBtn');
    btn.disabled = true;
    btn.textContent = '加载中...';
    try {
      adminSummary = await CLOUD.fetchAdminSummary();
      renderAdminSummary();
    } catch (err) {
      showToast('加载管理数据失败：' + err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = '刷新数据';
    }
  }

  function renderAdminSummary() {
    if (!adminSummary) return;
    const t = adminSummary.totals || {};
    $('admTotalUsers').textContent = String(t.total_users ?? 0);
    $('admActive7d').textContent = String(t.active_users_7d ?? 0);
    $('admTotalLogins').textContent = String(t.total_logins ?? 0);
    $('admSubmittedExams').textContent = String(t.total_submitted_exams ?? 0);
    $('admAvgScore').textContent = t.total_submitted_exams ? String(t.avg_score) : '--';
    $('admPassRate').textContent = t.total_submitted_exams ? `${t.pass_rate}%` : '--';

    renderAdminUsers();
    renderAdminDeptStats();
    renderAdminRecentExams();
    renderAdminRecentLogins();
  }

  function renderAdminUsers() {
    const list = (adminSummary && Array.isArray(adminSummary.users)) ? adminSummary.users : [];
    const kw = String($('adminUserSearch').value || '').trim().toLowerCase();
    const filtered = kw
      ? list.filter((u) => [u.full_name, u.login_id, u.phone, u.student_no, u.default_department].some((v) => String(v || '').toLowerCase().includes(kw)))
      : list;

    const container = $('adminUsersList');
    if (!filtered.length) {
      container.innerHTML = '<div class="empty-state">没有匹配的注册用户</div>';
      return;
    }

    container.innerHTML = filtered.map((u) => {
      const isAdmin = u.role === 'admin';
      const activeBadge = u.is_active
        ? '<span class="status-badge active">正常</span>'
        : '<span class="status-badge disabled">已停用</span>';
      const roleBadge = isAdmin
        ? '<span class="role-badge">管理员</span>'
        : '<span class="role-badge student">学员</span>';
      const actionsHtml = isAdmin
        ? '<span style="font-size:12px;color:#94a3b8">管理员受数据库保护</span>'
        : `<button type="button" class="mini-ghost-btn" data-admin-reset="${clean(u.id)}" data-admin-label="${clean(u.full_name)}（${clean(u.login_id)}）">重置密码</button>
           <button type="button" class="${u.is_active ? 'mini-danger-btn' : 'mini-primary-btn'}" data-admin-toggle="${clean(u.id)}" data-active-next="${u.is_active ? '0' : '1'}" data-admin-label="${clean(u.full_name)}">${u.is_active ? '停用账号' : '恢复启用'}</button>`;

      return `<article class="admin-user-card">
        <div class="admin-user-top">
          <div>
            <div class="admin-user-name">
              <strong>${clean(u.full_name)}</strong>
              ${roleBadge}
              ${activeBadge}
            </div>
            <div style="font-size:12px;color:#64748b;margin-top:4px">
              账号：${clean(u.login_id)}${u.phone && u.phone !== u.login_id ? ' · 手机：' + clean(u.phone) : ''}${u.default_department ? ' · 常用科室：' + clean(u.default_department) : ''}
            </div>
          </div>
          <small style="font-size:11px;color:#8592a6">注册于 ${formatShortDate(u.created_at)}</small>
        </div>

        <div class="admin-user-metrics">
          <div><b>${u.login_count ?? 0}</b><span>登录次数</span></div>
          <div><b>${u.submitted_count ?? 0}</b><span>交卷次数</span></div>
          <div><b>${u.avg_score != null ? u.avg_score : '--'}</b><span>平均分</span></div>
          <div><b>${u.unmastered_wrong ?? 0}</b><span>待攻克错题</span></div>
        </div>

        <div class="admin-user-foot">
          <span>最近登录：${formatShortDate(u.last_login_at)}</span>
          <div class="admin-user-actions">${actionsHtml}</div>
        </div>
      </article>`;
    }).join('');
  }

  function renderAdminDeptStats() {
    const stats = (adminSummary && Array.isArray(adminSummary.department_stats)) ? adminSummary.department_stats : [];
    const el = $('adminDeptStats');
    if (!stats.length) {
      el.innerHTML = '<div style="color:#8592a6;font-size:13px">暂无已交卷的科室考核统计</div>';
      return;
    }
    el.innerHTML = stats.map((d) => {
      const avg = Number(d.avg_score || 0);
      return `<div class="dept-stat-row">
        <div class="dept-stat-head">
          <strong>${clean(d.department)}</strong>
          <span style="color:#1d57c9;font-weight:650">均分 ${avg} 分</span>
        </div>
        <div class="dept-stat-bar"><div class="dept-stat-fill" style="width:${Math.min(100, Math.max(2, avg))}%"></div></div>
        <div class="dept-stat-sub">
          <span>交卷 ${d.submitted_count} 场 · ${d.learner_count} 人参与</span>
          <span>最高 ${d.best_score} 分 · 及格率 ${d.pass_rate}%</span>
        </div>
      </div>`;
    }).join('');
  }

  function renderAdminRecentExams() {
    const exams = (adminSummary && Array.isArray(adminSummary.recent_exams)) ? adminSummary.recent_exams : [];
    const el = $('adminRecentExams');
    if (!exams.length) {
      el.innerHTML = '<div style="color:#8592a6;font-size:13px">暂无考试记录</div>';
      return;
    }
    el.innerHTML = exams.map((s) => {
      const isSub = s.status === 'submitted';
      const score = s.score != null ? Number(s.score) : null;
      return `<div class="mini-log-item">
        <div>
          <strong>${clean(s.candidate_name)}（${clean(s.login_id)}）· ${clean(s.department)}考核 ${clean(s.version)}</strong>
          <small>${isSub ? `已交卷 · A1:${s.a1_score ?? '--'} A2:${s.a2_score ?? '--'} X:${s.x_score ?? '--'} · 已答 ${s.answered_count}/100` : `状态：${clean(s.status)} · 已答 ${s.answered_count}/100`}</small>
        </div>
        <div class="mini-log-time">
          <div style="font-size:16px;font-weight:700;color:${!isSub ? '#64748b' : score >= 60 ? '#148252' : '#d3444a'}">${isSub ? score + ' 分' : '进行中'}</div>
          <div>${formatShortDate(s.finished_at || s.started_at)}</div>
        </div>
      </div>`;
    }).join('');
  }

  function renderAdminRecentLogins() {
    const logins = (adminSummary && Array.isArray(adminSummary.recent_logins)) ? adminSummary.recent_logins : [];
    const el = $('adminRecentLogins');
    if (!logins.length) {
      el.innerHTML = '<div style="color:#8592a6;font-size:13px">暂无登录记录</div>';
      return;
    }
    const eventLabel = { register: '注册登录', login: '账号登录', session_resume: '自动续期' };
    el.innerHTML = logins.map((l) => `
      <div class="mini-log-item">
        <div>
          <strong>${clean(l.full_name)}（${clean(l.login_id)}）</strong>
          <small>${clean(eventLabel[l.event_type] || l.event_type)} · ${clean(l.device_label || '未知设备')}</small>
        </div>
        <div class="mini-log-time">${formatShortDate(l.logged_in_at)}</div>
      </div>`).join('');
  }

  function downloadCsv(filename, headers, rows) {
    const escapeCell = (val) => {
      const s = String(val == null ? '' : val);
      return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const csv = '\ufeff' + [headers, ...rows].map((r) => r.map(escapeCell).join(',')).join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 3000);
  }

  /* ===================== PWA INSTALL ===================== */

  function isStandalone() {
    return Boolean((window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || navigator.standalone === true);
  }

  function initializeInstall() {
    if (isStandalone()) $('installStrip').classList.add('hidden');
    window.addEventListener('beforeinstallprompt', (ev) => {
      ev.preventDefault();
      deferredInstallPrompt = ev;
      $('installBtn').textContent = '安装到桌面';
    });
    window.addEventListener('appinstalled', () => {
      deferredInstallPrompt = null;
      $('installStrip').classList.add('hidden');
      showToast('已添加到主屏幕');
    });
    $('installBtn').addEventListener('click', async () => {
      if (isStandalone()) { showToast('已经以桌面应用模式打开'); return; }
      if (location.protocol === 'file:') {
        $('installGuide').innerHTML = '<p>此文件目前是本地 HTML 预览，不能直接安装为 PWA。</p><ol><li>部署到 HTTPS 网站后在手机浏览器打开。</li><li>使用浏览器“分享 → 添加到主屏幕”即可。</li></ol>';
        revealOverlay('installOverlay');
        return;
      }
      if (deferredInstallPrompt) {
        deferredInstallPrompt.prompt();
        await deferredInstallPrompt.userChoice;
        deferredInstallPrompt = null;
        return;
      }
      const ua = navigator.userAgent || '';
      const ios = /iPhone|iPad|iPod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
      const instructions = ios
        ? '<p>在 iPhone 或 iPad 上添加桌面图标：</p><ol><li>使用 <b>Safari</b> 打开当前 HTTPS 网站。</li><li>点击浏览器的<b>分享</b>按钮（方框向上箭头）。</li><li>向下找到并点击<b>添加到主屏幕</b>，确认名称后点<b>添加</b>。</li></ol>'
        : '<p>在手机上添加桌面图标：</p><ol><li>使用 Chrome 等支持 PWA 的浏览器打开 HTTPS 网站。</li><li>点击浏览器菜单，找到<b>安装应用</b>或<b>添加到主屏幕</b>。</li></ol>';
      $('installGuide').innerHTML = instructions + '<p class="instruction-note">安装后可全屏打开，登录后答题进度与错题自动云端同步。</p>';
      revealOverlay('installOverlay');
    });
    $('installCloseBtn').addEventListener('click', () => hideOverlay('installOverlay'));
  }

  /* ===================== EVENTS BINDING ===================== */

  function bindEvents() {
    // Auth tabs & forms
    document.querySelectorAll('[data-auth-tab]').forEach((btn) => {
      btn.addEventListener('click', () => switchAuthTab(btn.dataset.authTab));
    });

    $('loginForm').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      setFormError('loginError', '');
      const loginId = $('loginIdInput').value.trim();
      const password = $('loginPasswordInput').value;
      if (!loginId) { setFormError('loginError', '请输入手机号或学号'); return; }
      if (!password) { setFormError('loginError', '请输入登录密码'); return; }

      const btn = $('loginSubmitBtn');
      btn.disabled = true;
      btn.textContent = '登录中...';
      try {
        const { user, profile } = await CLOUD.signIn({ loginId, password });
        $('loginPasswordInput').value = '';
        await onAuthenticated(user, profile);
        showToast(`欢迎回来，${profile.full_name}`);
      } catch (err) {
        setFormError('loginError', err.message || '登录失败');
      } finally {
        btn.disabled = false;
        btn.textContent = '登录并进入系统 →';
      }
    });

    $('registerForm').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      setFormError('registerError', '');
      const loginId = $('regLoginId').value.trim();
      const fullName = $('regFullName').value.trim();
      const phone = $('regPhone').value.trim();
      const defaultDepartment = $('regDepartment').value;
      const password = $('regPassword').value;
      const confirmPwd = $('regPasswordConfirm').value;

      if (!window.CLOUD_CONFIG.isValidLoginId(loginId)) {
        setFormError('registerError', '账号需为 4–32 位手机号或学号（仅支持数字、字母、下划线或短横线）');
        return;
      }
      if (!fullName) { setFormError('registerError', '请填写您的真实姓名'); return; }
      if (password.length < 6) { setFormError('registerError', '密码长度至少需要 6 位'); return; }
      if (password !== confirmPwd) { setFormError('registerError', '两次输入的密码不一致'); return; }

      const btn = $('registerSubmitBtn');
      btn.disabled = true;
      btn.textContent = '正在创建账号...';
      try {
        const { user, profile } = await CLOUD.registerStudent({
          loginId, fullName, password, phone, defaultDepartment
        });
        $('regPassword').value = '';
        $('regPasswordConfirm').value = '';
        await onAuthenticated(user, profile);
        showToast('注册成功，已自动登录！');
      } catch (err) {
        setFormError('registerError', err.message || '注册失败');
      } finally {
        btn.disabled = false;
        btn.textContent = '完成注册并登录 →';
      }
    });

    // Bottom main app tabs
    document.querySelectorAll('.app-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = btn.dataset.appTab;
        if (target === 'setupView') {
          showView('setupView');
          refreshSetupCloudState();
        } else if (target === 'profileView') {
          openProfileView();
        } else if (target === 'adminView') {
          openAdminView();
        }
      });
    });

    // Logout & Migration & Cloud Resume
    $('quickLogoutBtn').addEventListener('click', () => {
      if (window.confirm('确认退出当前账号吗？')) handleLogout();
    });
    $('profileLogoutBtn').addEventListener('click', () => {
      if (window.confirm('确认退出当前账号吗？')) handleLogout();
    });
    $('migrateNowBtn').addEventListener('click', handleLegacyMigration);
    $('dismissMigrateBtn').addEventListener('click', () => {
      const legacy = getLegacyLocalExamForMigration();
      if (legacy && currentUser) markKeyMigrated(currentUser.id, CLOUD.makeClientExamKey(legacy));
      $('migrationCard').classList.add('hidden');
      showToast('已忽略该条本机历史记录');
    });
    $('retryPendingSyncBtn').addEventListener('click', () => retryPendingSubmit(false));

    $('cloudResumeBtn').addEventListener('click', () => {
      if (!activeCloudSessionRow) return;
      try {
        exam = reconstructExamFromCloud(activeCloudSessionRow);
        currentIndex = exam.currentIndex || 0;
        saveExam();
        drawExam();
      } catch (err) {
        showToast('恢复云端考卷失败：' + err.message);
      }
    });

    // Setup form
    $('department').addEventListener('change', syncDepartmentQuickSelect);
    document.querySelectorAll('input[name=deptQuick]').forEach((radio) => radio.addEventListener('change', () => {
      if (!radio.checked) return;
      $('department').value = radio.value;
      $('deptFallback').open = false;
    }));
    $('setupForm').addEventListener('submit', startFromForm);
    $('resumeBtn').addEventListener('click', () => {
      if (!exam) return;
      currentIndex = exam.currentIndex || 0;
      drawExam();
    });

    // Exam controls
    $('backBtn').addEventListener('click', () => {
      if (window.confirm('返回首页？考试倒计时不会暂停，作答进度已同步保存。')) returnSetup();
    });
    $('settingsBtn').addEventListener('click', () => revealOverlay('settingsOverlay'));
    $('optionsList').addEventListener('click', (e) => {
      const el = e.target.closest('[data-option]');
      if (el) handleOption(Number(el.dataset.option));
    });
    $('prevBtn').addEventListener('click', () => moveTo(currentIndex - 1));
    $('nextBtn').addEventListener('click', () => {
      if (currentIndex === 99) { showToast('已到最后一题，可以点击“交卷”'); return; }
      moveTo(currentIndex + 1);
    });
    $('refreshBtn').addEventListener('click', () => {
      renderQuestion();
      flushCloudProgressSync();
      showToast('本题已刷新并触发云端同步');
    });
    $('markBtn').addEventListener('click', () => {
      const s = new Set(exam.marks);
      if (s.has(currentIndex)) s.delete(currentIndex);
      else s.add(currentIndex);
      exam.marks = Array.from(s).sort((a, b) => a - b);
      saveExam();
      renderQuestion();
      scheduleCloudProgressSync();
    });
    $('cardBtn').addEventListener('click', () => { buildCards(); revealOverlay('cardOverlay'); });
    $('cardSections').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-goto]');
      if (btn) { moveTo(Number(btn.dataset.goto)); hideOverlay('cardOverlay'); }
    });
    $('submitBtn').addEventListener('click', openConfirm);
    $('sheetSubmit').addEventListener('click', openConfirm);
    $('cancelSubmit').addEventListener('click', () => hideOverlay('confirmOverlay'));
    $('confirmSubmit').addEventListener('click', () => {
      hideOverlay('confirmOverlay');
      if (confirmAction) confirmAction();
    });
    document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => hideOverlay(b.dataset.close)));
    $('exitExam').addEventListener('click', () => { hideOverlay('settingsOverlay'); returnSetup(); });
    document.querySelectorAll('.font-btn').forEach((el) => el.addEventListener('click', () => {
      previewTextSize = Math.max(14, Math.min(24, previewTextSize + Number(el.dataset.size)));
      document.documentElement.style.setProperty('--fontSize', previewTextSize + 'px');
      showToast('字体大小已调整');
    }));
    document.querySelectorAll('[data-nav]').forEach((b) => b.addEventListener('click', () => {
      if (b.dataset.nav === '考试') return;
      if (b.dataset.nav === '首页') {
        if (window.confirm('离开当前考试返回首页？计时不会暂停，进度已保存。')) returnSetup();
      } else if (b.dataset.nav === '我的') {
        if (window.confirm('离开当前考试进入个人中心？计时不会暂停，进度已保存。')) {
          flushCloudProgressSync().finally(() => { stopTicker(); openProfileView('history'); });
        }
      } else {
        showToast('当前仅开放考试与个人中心模块');
      }
    }));

    // Result actions
    $('resultHome').addEventListener('click', returnSetup);
    $('reviewBtn').addEventListener('click', () => {
      if (!exam) return;
      openReviewModal(`${exam.department}出科考核 ${exam.version} · 解析`, buildReviewItemsFromCurrentExam());
    });
    $('resultToWrongBtn').addEventListener('click', () => openProfileView('wrong'));
    document.querySelectorAll('[data-filter]').forEach((b) => b.addEventListener('click', () => {
      reviewFilter = b.dataset.filter;
      document.querySelectorAll('[data-filter]').forEach((x) => x.classList.toggle('filter-selected', x === b));
      drawReview();
    }));
    $('restartBtn').addEventListener('click', async () => {
      if (!exam) return;
      await startNewExam({ person: exam.name, phone: exam.phone, dept: exam.department, version: exam.version });
    });
    $('exportBtn').addEventListener('click', saveResultFile);

    // Personal Center events
    document.querySelectorAll('[data-profile-tab]').forEach((b) => b.addEventListener('click', () => switchProfileTab(b.dataset.profileTab)));
    $('profileRefreshBtn').addEventListener('click', () => { loadProfileData(); showToast('正在刷新个人数据...'); });
    $('historyList').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-review-session]');
      if (btn) openCloudSessionReview(Number(btn.dataset.reviewSession), btn.dataset.reviewTitle || '历史考卷');
    });

    ['wrongDeptFilter', 'wrongTypeFilter', 'wrongStatusFilter'].forEach((id) => {
      $(id).addEventListener('change', renderWrongList);
    });

    $('wrongList').addEventListener('click', async (e) => {
      const optBtn = e.target.closest('[data-wrong-opt]');
      if (optBtn) {
        const [wid, idxStr] = optBtn.dataset.wrongOpt.split(':');
        const idx = Number(idxStr);
        const w = myWrongQuestions.find((x) => String(x.id) === wid);
        if (!w) return;
        const st = wrongPracticeState[w.id] || { mode: 'practice', selected: [] };
        if (w.question_type === 'X') {
          const set = new Set(st.selected);
          if (set.has(idx)) set.delete(idx); else set.add(idx);
          st.selected = Array.from(set).sort((a, b) => a - b);
        } else {
          st.selected = [idx];
        }
        wrongPracticeState[w.id] = st;
        renderWrongList();
        return;
      }

      const practiceBtn = e.target.closest('[data-wrong-practice]');
      if (practiceBtn) {
        wrongPracticeState[practiceBtn.dataset.wrongPractice] = { mode: 'practice', selected: [] };
        renderWrongList();
        return;
      }

      const checkBtn = e.target.closest('[data-wrong-check]');
      if (checkBtn) {
        const id = checkBtn.dataset.wrongCheck;
        const st = wrongPracticeState[id];
        if (!st || !st.selected.length) { showToast('请先选择答案再核对'); return; }
        st.mode = 'checked';
        renderWrongList();
        return;
      }

      const cancelBtn = e.target.closest('[data-wrong-cancel]');
      if (cancelBtn) {
        delete wrongPracticeState[cancelBtn.dataset.wrongCancel];
        renderWrongList();
        return;
      }

      const explainBtn = e.target.closest('[data-wrong-explain]');
      if (explainBtn) {
        const id = explainBtn.dataset.wrongExplain;
        const cur = wrongPracticeState[id];
        if (cur && cur.mode === 'explain') delete wrongPracticeState[id];
        else wrongPracticeState[id] = { mode: 'explain', selected: [] };
        renderWrongList();
        return;
      }

      const masterBtn = e.target.closest('[data-wrong-master]');
      if (masterBtn) {
        const id = Number(masterBtn.dataset.wrongMaster);
        const next = masterBtn.dataset.masterNext === '1';
        try {
          await CLOUD.setWrongQuestionMastered(id, next);
          const item = myWrongQuestions.find((x) => x.id === id);
          if (item) item.mastered = next;
          renderProfileKpis();
          renderWrongList();
          showToast(next ? '已标记为掌握' : '已移回待攻克列表');
        } catch (err) {
          showToast(err.message);
        }
        return;
      }

      const delBtn = e.target.closest('[data-wrong-delete]');
      if (delBtn) {
        const id = Number(delBtn.dataset.wrongDelete);
        if (!window.confirm('确认从错题本移除这道题吗？')) return;
        try {
          await CLOUD.deleteWrongQuestion(id);
          myWrongQuestions = myWrongQuestions.filter((x) => x.id !== id);
          delete wrongPracticeState[id];
          renderProfileKpis();
          renderWrongList();
          showToast('已从错题本移除');
        } catch (err) {
          showToast(err.message);
        }
      }
    });

    $('profileEditForm').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const fullName = $('profFullName').value.trim();
      const phone = $('profPhone').value.trim();
      const studentNo = $('profStudentNo').value.trim();
      const defaultDepartment = $('profDept').value;
      if (!fullName) { showToast('姓名不能为空'); return; }

      const btn = $('saveProfileBtn');
      btn.disabled = true;
      try {
        currentProfile = await CLOUD.updateProfile(currentUser.id, {
          full_name: fullName,
          phone,
          student_no: studentNo,
          default_department: defaultDepartment
        });
        updateUserUI();
        showToast('个人资料已保存至云端');
      } catch (err) {
        showToast(err.message);
      } finally {
        btn.disabled = false;
      }
    });

    $('passwordChangeForm').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const p1 = $('newPasswordInput').value;
      const p2 = $('confirmNewPasswordInput').value;
      if (p1.length < 6) { showToast('新密码长度至少 6 位'); return; }
      if (p1 !== p2) { showToast('两次输入的新密码不一致'); return; }

      const btn = $('savePasswordBtn');
      btn.disabled = true;
      try {
        await CLOUD.updatePassword(p1);
        $('newPasswordInput').value = '';
        $('confirmNewPasswordInput').value = '';
        showToast('登录密码已更新');
      } catch (err) {
        showToast(err.message);
      } finally {
        btn.disabled = false;
      }
    });

    // Admin events
    document.querySelectorAll('[data-admin-tab]').forEach((b) => b.addEventListener('click', () => switchAdminTab(b.dataset.adminTab)));
    $('adminRefreshBtn').addEventListener('click', loadAdminDashboard);
    $('adminUserSearch').addEventListener('input', renderAdminUsers);

    $('adminUsersList').addEventListener('click', async (e) => {
      const rstBtn = e.target.closest('[data-admin-reset]');
      if (rstBtn) {
        adminResetTarget = { id: rstBtn.dataset.adminReset, label: rstBtn.dataset.adminLabel };
        $('adminResetTargetDesc').textContent = `正在为「${adminResetTarget.label}」设置新密码`;
        $('adminResetPasswordInput').value = '';
        revealOverlay('adminResetOverlay');
        $('adminResetPasswordInput').focus();
        return;
      }
      const togBtn = e.target.closest('[data-admin-toggle]');
      if (togBtn) {
        const uid = togBtn.dataset.adminToggle;
        const nextActive = togBtn.dataset.activeNext === '1';
        const label = togBtn.dataset.adminLabel || '该学员';
        if (!window.confirm(`确定要${nextActive ? '恢复启用' : '停用'}「${label}」的账号吗？`)) return;
        try {
          await CLOUD.adminManageUser('set_active', uid, { is_active: nextActive });
          showToast(nextActive ? '已恢复该账号' : '已停用该账号');
          await loadAdminDashboard();
        } catch (err) {
          showToast(err.message);
        }
      }
    });

    $('cancelAdminReset').addEventListener('click', () => {
      adminResetTarget = null;
      hideOverlay('adminResetOverlay');
    });
    $('confirmAdminReset').addEventListener('click', async () => {
      if (!adminResetTarget) return;
      const newPassword = $('adminResetPasswordInput').value;
      if (newPassword.length < 6) { showToast('新密码长度至少 6 位'); return; }
      const btn = $('confirmAdminReset');
      btn.disabled = true;
      try {
        await CLOUD.adminManageUser('reset_password', adminResetTarget.id, { new_password: newPassword });
        hideOverlay('adminResetOverlay');
        showToast(`已成功重置 ${adminResetTarget.label} 的密码`);
        adminResetTarget = null;
      } catch (err) {
        showToast(err.message);
      } finally {
        btn.disabled = false;
      }
    });

    $('exportUsersCsvBtn').addEventListener('click', () => {
      const users = (adminSummary && adminSummary.users) || [];
      if (!users.length) { showToast('暂无用户数据可导出'); return; }
      downloadCsv(
        `出科考核_用户名单_${new Date().toISOString().slice(0, 10)}.csv`,
        ['账号', '姓名', '手机号', '学号', '常用科室', '角色', '状态', '登录次数', '交卷次数', '平均分', '最高分', '待攻克错题', '最近登录时间', '注册时间'],
        users.map((u) => [
          u.login_id, u.full_name, u.phone, u.student_no, u.default_department,
          u.role === 'admin' ? '管理员' : '学员', u.is_active ? '正常' : '已停用',
          u.login_count, u.submitted_count, u.avg_score ?? '', u.best_score ?? '',
          u.unmastered_wrong, formatDateTime(u.last_login_at), formatDateTime(u.created_at)
        ])
      );
    });

    $('exportExamsCsvBtn').addEventListener('click', () => {
      const exams = (adminSummary && adminSummary.recent_exams) || [];
      if (!exams.length) { showToast('暂无考试记录可导出'); return; }
      downloadCsv(
        `出科考核_成绩明细_${new Date().toISOString().slice(0, 10)}.csv`,
        ['账号', '姓名', '科室', '场次', '状态', '总分', 'A1得分', 'A2得分', 'X得分', '已答题数', '来源', '开始时间', '交卷时间'],
        exams.map((s) => [
          s.login_id, s.candidate_name, s.department, s.version, s.status,
          s.score ?? '', s.a1_score ?? '', s.a2_score ?? '', s.x_score ?? '',
          s.answered_count, s.source, formatDateTime(s.started_at), formatDateTime(s.finished_at)
        ])
      );
    });

    $('copyAdminSqlBtn').addEventListener('click', async () => {
      const text = $('adminGrantSql').textContent;
      try {
        await navigator.clipboard.writeText(text);
        showToast('SQL 已复制，请在 Supabase SQL Editor 执行');
      } catch (_) {
        showToast('请手动选中上方 SQL 复制');
      }
    });

    // Visibility & online recovery
    document.addEventListener('visibilitychange', () => {
      if (document.hidden && exam && !exam.submitted) {
        flushCloudProgressSync();
      } else if (!document.hidden && exam && !exam.submitted) {
        updateTimer();
      }
    });
    window.addEventListener('online', () => {
      if (currentUser && exam && exam.submitted && exam.cloudPendingSubmit) {
        retryPendingSubmit(true);
      } else if (currentUser && exam && !exam.submitted && exam.cloudSessionId) {
        flushCloudProgressSync();
      }
    });
  }

  /* ===================== BOOTSTRAP ===================== */

  async function bootstrap() {
    const warning = $('jsWarning');
    if (warning) warning.classList.add('hidden');
    populateDepartmentSelects();
    bindEvents();
    initializeInstall();

    if (!CLOUD || !CLOUD.isAvailable()) {
      showAuthScreen();
      setFormError('loginError', '云端服务脚本加载失败，请确认网络连接后刷新页面。');
      return;
    }

    try {
      const session = await CLOUD.getActiveSession();
      if (session && session.user) {
        const profile = await CLOUD.fetchProfile(session.user.id);
        if (!profile.is_active) {
          await CLOUD.signOut().catch(() => {});
          showAuthScreen();
          setFormError('loginError', '您的账号已被停用，请联系管理员');
          return;
        }
        await onAuthenticated(session.user, profile);
      } else {
        showAuthScreen();
      }
    } catch (err) {
      console.warn('Session bootstrap fallback:', err.message);
      showAuthScreen();
    }
  }

  bootstrap();

  if ('serviceWorker' in navigator && window.isSecureContext && /^https?:$/.test(location.protocol)) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(() => {});
    });
  }
})();
