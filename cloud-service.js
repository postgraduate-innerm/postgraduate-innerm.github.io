/*
 * 云端数据与认证服务层（基于 Supabase Auth + PostgREST + Edge Functions）
 */
(function (global) {
  'use strict';

  const cfg = global.CLOUD_CONFIG || {};
  const sb = cfg.client;

  function ensureClient() {
    if (!sb) {
      throw new Error('云端 SDK 未加载，请刷新页面或检查网络连接');
    }
    return sb;
  }

  function translateAuthError(err) {
    const msg = String((err && (err.message || err.error_description || err.error)) || '请求失败');
    if (/invalid login credentials/i.test(msg)) return '手机号/学号或密码错误，请检查后重试';
    if (/user is banned|banned/i.test(msg)) return '该账号已被管理员停用，请联系管理员';
    if (/email not confirmed/i.test(msg)) return '账号尚未激活，请联系管理员';
    if (/network|failed to fetch|load failed/i.test(msg)) return '网络连接失败，请检查网络后重试';
    if (/password should be at least/i.test(msg)) return '密码长度至少需要 6 位';
    if (/same password/i.test(msg)) return '新密码不能与当前密码相同';
    return msg;
  }

  function isCorrectAnswer(userAns, correctAns) {
    if (!Array.isArray(userAns) || !Array.isArray(correctAns) || userAns.length !== correctAns.length) {
      return false;
    }
    const set = new Set(userAns);
    return correctAns.every((x) => set.has(x));
  }

  function computeExamBreakdown(exam) {
    const questions = exam.questions || [];
    const answers = exam.answers || [];
    let score = 0;
    let a1 = 0;
    let a2 = 0;
    let x = 0;
    let answeredCount = 0;

    for (let i = 0; i < questions.length; i++) {
      const q = questions[i];
      const u = answers[i] || [];
      if (u.length > 0) answeredCount++;
      if (isCorrectAnswer(u, q.answer)) {
        score++;
        if (q.type === 'A1') a1++;
        else if (q.type === 'A2') a2++;
        else x++;
      }
    }
    return { score, a1, a2, x, answeredCount };
  }

  function makeClientExamKey(exam) {
    const seed = exam.seed != null ? String(exam.seed) : '0';
    const startedAt = exam.startedAt != null ? String(exam.startedAt) : String(Date.now());
    return seed + ':' + startedAt;
  }

  async function callEdgeFunction(fnName, body, accessToken) {
    const headers = {
      'Content-Type': 'application/json',
      apikey: cfg.SUPABASE_PUBLISHABLE_KEY
    };
    if (accessToken) {
      headers.Authorization = 'Bearer ' + accessToken;
    }
    let res;
    try {
      res = await fetch(cfg.SUPABASE_URL + '/functions/v1/' + fnName, {
        method: 'POST',
        headers,
        body: JSON.stringify(body || {})
      });
    } catch (_) {
      throw new Error('网络异常，无法连接云端服务，请稍后重试');
    }
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch (_) {
      json = null;
    }
    if (!res.ok) {
      throw new Error((json && (json.error || json.message)) || ('请求失败（HTTP ' + res.status + '）'));
    }
    return json;
  }

  async function registerStudent({ loginId, fullName, password, phone, studentNo, defaultDepartment }) {
    const client = ensureClient();
    const normalized = cfg.normalizeLoginId(loginId);
    if (!cfg.isValidLoginId(normalized)) {
      throw new Error('账号需为 4–32 位手机号或学号（仅支持数字、字母、下划线或短横线）');
    }

    await callEdgeFunction('student-register', {
      login_id: normalized,
      full_name: String(fullName || '').trim(),
      password: String(password || ''),
      phone: String(phone || '').trim(),
      student_no: String(studentNo || '').trim(),
      default_department: String(defaultDepartment || '').trim()
    });

    const email = cfg.loginIdToEmail(normalized);
    const { data, error } = await client.auth.signInWithPassword({ email, password });
    if (error || !data || !data.session) {
      throw new Error(translateAuthError(error || '注册成功但自动登录失败，请手动登录'));
    }

    const profile = await fetchProfile(data.user.id);
    recordLoginLog(data.user.id, normalized, 'register').catch(() => {});
    return { session: data.session, user: data.user, profile };
  }

  async function signIn({ loginId, password }) {
    const client = ensureClient();
    const normalized = cfg.normalizeLoginId(loginId);
    if (!cfg.isValidLoginId(normalized)) {
      throw new Error('请输入有效的手机号或学号（4–32 位）');
    }
    const email = cfg.loginIdToEmail(normalized);
    const { data, error } = await client.auth.signInWithPassword({ email, password });
    if (error || !data || !data.session) {
      throw new Error(translateAuthError(error));
    }

    const profile = await fetchProfile(data.user.id);
    if (!profile.is_active) {
      await client.auth.signOut().catch(() => {});
      throw new Error('该账号已被管理员停用，请联系管理员');
    }

    recordLoginLog(data.user.id, profile.login_id || normalized, 'login').catch(() => {});
    return { session: data.session, user: data.user, profile };
  }

  async function signOut() {
    const client = ensureClient();
    const { error } = await client.auth.signOut();
    if (error) throw new Error(translateAuthError(error));
  }

  async function getActiveSession() {
    const client = ensureClient();
    const { data, error } = await client.auth.getSession();
    if (error) throw new Error(translateAuthError(error));
    return data.session || null;
  }

  async function fetchProfile(userId) {
    const client = ensureClient();
    const { data, error } = await client
      .from('profiles')
      .select('id, login_id, full_name, phone, student_no, default_department, default_version, role, is_active, login_count, last_login_at, created_at')
      .eq('id', userId)
      .single();

    if (error || !data) {
      throw new Error('获取个人资料失败：' + (error ? error.message : '资料不存在'));
    }
    return data;
  }

  async function updateProfile(userId, patch) {
    const client = ensureClient();
    const safePatch = {};
    if (patch.full_name !== undefined) safePatch.full_name = String(patch.full_name).trim();
    if (patch.phone !== undefined) safePatch.phone = String(patch.phone).trim();
    if (patch.student_no !== undefined) safePatch.student_no = String(patch.student_no).trim();
    if (patch.default_department !== undefined) safePatch.default_department = String(patch.default_department).trim();
    if (patch.default_version !== undefined) safePatch.default_version = Number(patch.default_version) === 2 ? 2 : 1;

    const { data, error } = await client
      .from('profiles')
      .update(safePatch)
      .eq('id', userId)
      .select('id, login_id, full_name, phone, student_no, default_department, default_version, role, is_active, login_count, last_login_at, created_at')
      .single();

    if (error) throw new Error('保存资料失败：' + error.message);
    return data;
  }

  async function updatePassword(newPassword) {
    const client = ensureClient();
    const { error } = await client.auth.updateUser({ password: newPassword });
    if (error) throw new Error(translateAuthError(error));
  }

  async function recordLoginLog(userId, loginId, eventType) {
    const client = ensureClient();
    const { error } = await client.from('login_logs').insert({
      user_id: userId,
      login_id: loginId,
      event_type: eventType || 'login',
      device_label: cfg.detectDeviceLabel(),
      user_agent: String(navigator.userAgent || '').slice(0, 260)
    });
    if (error) console.warn('recordLoginLog skipped:', error.message);
  }

  async function fetchMyLoginLogs(userId, limit) {
    const client = ensureClient();
    const { data, error } = await client
      .from('login_logs')
      .select('id, event_type, device_label, logged_in_at')
      .eq('user_id', userId)
      .order('logged_in_at', { ascending: false })
      .limit(limit || 15);
    if (error) throw new Error('读取登录记录失败：' + error.message);
    return data || [];
  }

  async function loadActiveCloudExam(userId) {
    const client = ensureClient();
    const { data, error } = await client
      .from('exam_sessions')
      .select('id, client_exam_key, candidate_name, candidate_phone, department, version, seed, status, started_at, deadline_at, current_index, answered_count, marks, answers_snapshot, source, updated_at')
      .eq('user_id', userId)
      .eq('status', 'in_progress')
      .order('updated_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) throw new Error('读取云端未完成考试失败：' + error.message);
    return data || null;
  }

  async function abandonOtherActiveExams(userId, keepSessionId) {
    const client = ensureClient();
    let query = client
      .from('exam_sessions')
      .update({ status: 'abandoned' })
      .eq('user_id', userId)
      .eq('status', 'in_progress');
    if (keepSessionId) {
      query = query.neq('id', keepSessionId);
    }
    const { error } = await query;
    if (error) console.warn('abandonOtherActiveExams:', error.message);
  }

  async function createCloudExam(userId, exam, source) {
    const client = ensureClient();
    const clientKey = makeClientExamKey(exam);
    const { data, error } = await client
      .from('exam_sessions')
      .insert({
        user_id: userId,
        client_exam_key: clientKey,
        candidate_name: exam.name,
        candidate_phone: exam.phone || '',
        department: exam.department,
        version: Number(exam.version) === 2 ? 2 : 1,
        seed: Number(exam.seed),
        status: 'in_progress',
        started_at: new Date(exam.startedAt).toISOString(),
        deadline_at: new Date(exam.deadline).toISOString(),
        current_index: Number(exam.currentIndex || 0),
        total_questions: (exam.questions || []).length || 100,
        answered_count: (exam.answers || []).reduce((n, a) => n + (a && a.length ? 1 : 0), 0),
        marks: exam.marks || [],
        answers_snapshot: exam.answers || [],
        source: source || 'web'
      })
      .select('id, client_exam_key')
      .single();

    if (error) throw new Error('创建云端考卷失败：' + error.message);
    return data;
  }

  async function syncExamProgress(sessionId, exam, currentIndex) {
    const client = ensureClient();
    const answered = (exam.answers || []).reduce((n, a) => n + (a && a.length ? 1 : 0), 0);
    const { error } = await client
      .from('exam_sessions')
      .update({
        current_index: Math.max(0, Math.min(99, Number(currentIndex || 0))),
        answered_count: answered,
        marks: exam.marks || [],
        answers_snapshot: exam.answers || []
      })
      .eq('id', sessionId)
      .eq('status', 'in_progress');

    if (error) throw new Error('同步进度失败：' + error.message);
  }

  async function submitCloudExam(userId, exam, source) {
    const client = ensureClient();
    const clientKey = makeClientExamKey(exam);
    const stats = computeExamBreakdown(exam);
    const finishedIso = new Date(exam.finishedAt || Date.now()).toISOString();
    let sessionId = exam.cloudSessionId || null;

    if (!sessionId) {
      // Idempotency lookup by client_exam_key to avoid duplicate migration rows
      const { data: existing } = await client
        .from('exam_sessions')
        .select('id, status')
        .eq('user_id', userId)
        .eq('client_exam_key', clientKey)
        .maybeSingle();

      if (existing) {
        sessionId = existing.id;
      }
    }

    const sessionPayload = {
      candidate_name: exam.name,
      candidate_phone: exam.phone || '',
      department: exam.department,
      version: Number(exam.version) === 2 ? 2 : 1,
      seed: Number(exam.seed),
      status: 'submitted',
      started_at: new Date(exam.startedAt || Date.now()).toISOString(),
      deadline_at: new Date(exam.deadline || Date.now()).toISOString(),
      finished_at: finishedIso,
      timed_out: !!exam.timedOut,
      current_index: Math.max(0, Math.min(99, Number(exam.currentIndex || 0))),
      total_questions: (exam.questions || []).length || 100,
      answered_count: stats.answeredCount,
      score: stats.score,
      a1_score: stats.a1,
      a2_score: stats.a2,
      x_score: stats.x,
      marks: exam.marks || [],
      answers_snapshot: exam.answers || [],
      source: source || 'web'
    };

    if (sessionId) {
      const { error: updErr } = await client
        .from('exam_sessions')
        .update(sessionPayload)
        .eq('id', sessionId)
        .eq('user_id', userId);
      if (updErr) throw new Error('上传交卷结果失败：' + updErr.message);
    } else {
      const { data: insData, error: insErr } = await client
        .from('exam_sessions')
        .insert({ user_id: userId, client_exam_key: clientKey, ...sessionPayload })
        .select('id')
        .single();
      if (insErr) throw new Error('保存云端考试记录失败：' + insErr.message);
      sessionId = insData.id;
    }

    // Batch upsert all 100 answers into public.exam_answers
    const markSet = new Set(exam.marks || []);
    const answerRows = (exam.questions || []).map((q, idx) => {
      const selected = (exam.answers && exam.answers[idx]) ? exam.answers[idx] : [];
      const answered = selected.length > 0;
      const correct = isCorrectAnswer(selected, q.answer);
      return {
        session_id: sessionId,
        user_id: userId,
        question_index: idx,
        question_key: q.id,
        department: exam.department,
        question_type: q.type,
        question_text: q.text,
        options: q.options,
        selected_options: selected,
        correct_options: q.answer,
        is_answered: answered,
        is_correct: correct,
        is_marked: markSet.has(idx),
        explanation: q.explanation || '',
        answered_at: finishedIso
      };
    });

    if (answerRows.length > 0) {
      const { error: ansErr } = await client
        .from('exam_answers')
        .upsert(answerRows, { onConflict: 'session_id,question_index' });
      if (ansErr) throw new Error('保存答题明细失败：' + ansErr.message);
    }

    // Record actually-answered incorrect questions into persistent wrong_questions notebook
    const wrongItems = answerRows
      .filter((r) => r.is_answered && !r.is_correct)
      .map((r) => ({
        question_key: r.question_key,
        department: r.department,
        question_type: r.question_type,
        question_text: r.question_text,
        options: r.options,
        correct_options: r.correct_options,
        last_selected_options: r.selected_options,
        explanation: r.explanation
      }));

    if (wrongItems.length > 0) {
      const { error: wErr } = await client.rpc('upsert_wrong_questions', {
        p_session_id: sessionId,
        p_items: wrongItems
      });
      if (wErr) console.warn('upsert_wrong_questions warning:', wErr.message);
    }

    return { sessionId, wrongCount: wrongItems.length, stats };
  }

  async function migrateLocalExam(userId, localExam) {
    if (!localExam || !Array.isArray(localExam.questions) || localExam.questions.length !== 100) {
      return { migrated: false, reason: 'no_valid_exam' };
    }
    const client = ensureClient();
    const clientKey = makeClientExamKey(localExam);

    const { data: existing } = await client
      .from('exam_sessions')
      .select('id, status')
      .eq('user_id', userId)
      .eq('client_exam_key', clientKey)
      .maybeSingle();

    if (existing) {
      return { migrated: true, alreadyExists: true, sessionId: existing.id, status: existing.status };
    }

    const isExpired = !localExam.submitted && localExam.deadline && Date.now() >= localExam.deadline;
    if (localExam.submitted || isExpired) {
      const examCopy = {
        ...localExam,
        submitted: true,
        timedOut: localExam.submitted ? !!localExam.timedOut : true,
        finishedAt: localExam.finishedAt || localExam.deadline || Date.now()
      };
      const result = await submitCloudExam(userId, examCopy, 'local_migration');
      return { migrated: true, alreadyExists: false, sessionId: result.sessionId, status: 'submitted' };
    } else {
      const created = await createCloudExam(userId, localExam, 'local_migration');
      return { migrated: true, alreadyExists: false, sessionId: created.id, status: 'in_progress' };
    }
  }

  async function fetchExamHistory(userId) {
    const client = ensureClient();
    const { data, error } = await client
      .from('exam_sessions')
      .select('id, department, version, status, score, a1_score, a2_score, x_score, answered_count, total_questions, timed_out, source, started_at, finished_at')
      .eq('user_id', userId)
      .eq('status', 'submitted')
      .order('finished_at', { ascending: false })
      .limit(100);
    if (error) throw new Error('读取历史成绩失败：' + error.message);
    return data || [];
  }

  async function fetchSessionAnswers(sessionId) {
    const client = ensureClient();
    const { data, error } = await client
      .from('exam_answers')
      .select('question_index, question_key, department, question_type, question_text, options, selected_options, correct_options, is_answered, is_correct, is_marked, explanation')
      .eq('session_id', sessionId)
      .order('question_index', { ascending: true });
    if (error) throw new Error('读取考卷解析失败：' + error.message);
    return data || [];
  }

  async function fetchWrongQuestions(userId) {
    const client = ensureClient();
    const { data, error } = await client
      .from('wrong_questions')
      .select('id, question_key, department, question_type, question_text, options, correct_options, last_selected_options, explanation, wrong_count, mastered, last_wrong_at')
      .eq('user_id', userId)
      .order('mastered', { ascending: true })
      .order('last_wrong_at', { ascending: false })
      .limit(300);
    if (error) throw new Error('读取错题本失败：' + error.message);
    return data || [];
  }

  async function setWrongQuestionMastered(wrongId, mastered) {
    const client = ensureClient();
    const { error } = await client
      .from('wrong_questions')
      .update({ mastered: !!mastered })
      .eq('id', wrongId);
    if (error) throw new Error('更新错题状态失败：' + error.message);
  }

  async function deleteWrongQuestion(wrongId) {
    const client = ensureClient();
    const { error } = await client
      .from('wrong_questions')
      .delete()
      .eq('id', wrongId);
    if (error) throw new Error('删除错题失败：' + error.message);
  }

  async function fetchAdminSummary() {
    const client = ensureClient();
    const { data, error } = await client.rpc('get_admin_dashboard_summary');
    if (error) throw new Error(error.message || '读取管理员统计失败');
    return data;
  }

  async function adminManageUser(action, targetUserId, extra) {
    const client = ensureClient();
    const { data: sessData } = await client.auth.getSession();
    const token = sessData && sessData.session ? sessData.session.access_token : '';
    if (!token) throw new Error('管理员登录状态已失效，请重新登录');
    return callEdgeFunction('admin-manage-user', {
      action,
      target_user_id: targetUserId,
      ...(extra || {})
    }, token);
  }

  global.CLOUD_SERVICE = {
    isAvailable: () => Boolean(sb),
    makeClientExamKey,
    computeExamBreakdown,
    isCorrectAnswer,
    registerStudent,
    signIn,
    signOut,
    getActiveSession,
    fetchProfile,
    updateProfile,
    updatePassword,
    recordLoginLog,
    fetchMyLoginLogs,
    loadActiveCloudExam,
    abandonOtherActiveExams,
    createCloudExam,
    syncExamProgress,
    submitCloudExam,
    migrateLocalExam,
    fetchExamHistory,
    fetchSessionAnswers,
    fetchWrongQuestions,
    setWrongQuestionMastered,
    deleteWrongQuestion,
    fetchAdminSummary,
    adminManageUser
  };
})(window);
