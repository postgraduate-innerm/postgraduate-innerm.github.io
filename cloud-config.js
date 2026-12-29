/*
 * Supabase 前端公开配置（仅包含 Project URL 与 Publishable key）。
 * 严禁在前端代码中存放 service_role、Secret key 或数据库密码。
 * 所有数据隔离与管理员权限均由 Supabase Postgres RLS 与触发器强制保护。
 */
(function (global) {
  'use strict';

  const SUPABASE_URL = 'https://ylygkypymsiwhknomsee.supabase.co';
  const SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_5q0jAhE2KC2KIMElMuzmBA_BgYBpLh4';
  const SYNTHETIC_EMAIL_DOMAIN = 'student.innerm.app';

  function normalizeLoginId(raw) {
    return String(raw == null ? '' : raw).trim().toLowerCase();
  }

  function isValidLoginId(loginId) {
    return /^[a-z0-9_-]{4,32}$/.test(normalizeLoginId(loginId));
  }

  function loginIdToEmail(loginId) {
    return 'u_' + normalizeLoginId(loginId) + '@' + SYNTHETIC_EMAIL_DOMAIN;
  }

  function detectDeviceLabel() {
    const ua = navigator.userAgent || '';
    const isWeChat = /MicroMessenger/i.test(ua);
    const isIOS = /iPhone|iPad|iPod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const isAndroid = /Android/i.test(ua);
    const isMac = /Macintosh|Mac OS X/i.test(ua) && !isIOS;
    const isWin = /Windows/i.test(ua);

    let os = '其他设备';
    if (isIOS) os = 'iOS';
    else if (isAndroid) os = 'Android';
    else if (isWin) os = 'Windows';
    else if (isMac) os = 'macOS';

    let browser = '浏览器';
    if (isWeChat) browser = '微信';
    else if (/Edg\//i.test(ua)) browser = 'Edge';
    else if (/Chrome\//i.test(ua) && !/Edg\//i.test(ua)) browser = 'Chrome';
    else if (/Safari\//i.test(ua) && !/Chrome\//i.test(ua)) browser = 'Safari';
    else if (/Firefox\//i.test(ua)) browser = 'Firefox';

    return os + ' · ' + browser;
  }

  let client = null;
  if (global.supabase && typeof global.supabase.createClient === 'function') {
    client = global.supabase.createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: false,
        storageKey: 'innerm_exam_supabase_auth_v1'
      }
    });
  }

  global.CLOUD_CONFIG = {
    SUPABASE_URL,
    SUPABASE_PUBLISHABLE_KEY,
    SYNTHETIC_EMAIL_DOMAIN,
    client,
    normalizeLoginId,
    isValidLoginId,
    loginIdToEmail,
    detectDeviceLabel
  };
})(window);
