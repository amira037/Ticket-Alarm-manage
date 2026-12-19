// api/admin.js — 관리자 전용 API
// POST /api/admin  { action, ...payload }

import {
  perfDb, resolvePid, allocateResNum,
  listPerformances, getDefaultPid, setDefaultPid, createPerformance, setPerformanceArchived,
  emptyPerformance,
} from '../lib/db.js';
import { sendTicketAlimtalk, sendReminderAlimtalk, sendChangeCompleteAlimtalk, sendCancelCompleteAlimtalk, sendReservationAlimtalk, alimResult } from '../lib/alimtalk.js';

const ADMIN_KEY = process.env.ADMIN_KEY || 'bluebline2025';

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-admin-key, x-perf-id');
  if (req.method === 'OPTIONS') return res.status(200).end();

  // 관리자 인증
  const adminKey = req.headers['x-admin-key'];
  if (adminKey !== ADMIN_KEY)
    return res.status(401).json({ error: '인증 실패' });

  const action  = req.method === 'POST' ? req.body?.action : null;
  const payload = req.method === 'POST' ? (({ action: _a, ...rest }) => rest)(req.body || {}) : {};

  // ── 공연 목록 관리 (공연 선택과 무관) ─────────────────────
  if (action === 'createPerformance') {
    const name      = String(payload.name || '').trim();
    const resPrefix = String(payload.resPrefix || '').trim().toUpperCase();
    if (!name) return res.status(400).json({ success: false, message: '공연명을 입력해 주세요.' });
    if (resPrefix && !/^[A-Z]{2}$/.test(resPrefix))
      return res.status(400).json({ success: false, message: '예약번호 접두어는 영문 대문자 2자리여야 합니다.' });
    const pid = await createPerformance({ name, resPrefix, copyFrom: payload.copyFrom || null });
    return res.status(200).json({ success: true, pid });
  }

  if (action === 'setDefaultPerformance') {
    const ok = await setDefaultPid(payload.pid);
    return res.status(ok ? 200 : 404).json({ success: ok });
  }

  if (action === 'archivePerformance') {
    if (payload.archived && payload.pid === await getDefaultPid())
      return res.status(400).json({ success: false, message: '기본 공연은 보관할 수 없습니다. 먼저 다른 공연을 기본으로 지정해 주세요.' });
    const ok = await setPerformanceArchived(payload.pid, payload.archived);
    return res.status(ok ? 200 : 404).json({ success: ok });
  }

  // ── 이하 선택된 공연(x-perf-id) 기준 ──────────────────────
  const pid = await resolvePid(req);
  if (!pid) return res.status(404).json({ success: false, error: '공연을 찾을 수 없습니다.', message: '공연을 찾을 수 없습니다.' });
  const db = perfDb(pid);

  // 전체 데이터 조회
  if (req.method === 'GET') {
    const [reservations, sessions, presets, performance, seatAlloc] = await Promise.all([
      db.getReservations(),
      db.getSessions(),
      db.getPresets(),
      db.getPerformance(),
      db.getSeatAlloc(),
    ]);

    // 각 회차의 판매 매수 — 예매 페이지(api/config.js)와 같은 기준:
    // 우리 시스템(직접) 입금확인 + 미입금 + 현장결제예정. 네이버·인터파크는 판매처별 배정석이 따로라 빼고 센다.
    const isDirectSrc = r => !r.source || r.source === '직접';
    const sumQty = list => list.reduce((sum, r) => sum + (r.quantity||0), 0);
    const sessionsWithBooked = sessions.map(s => {
      const mine      = reservations.filter(r => r.sessionId === s.id);
      const confirmed = sumQty(mine.filter(r => r.payStatus === '입금확인' && isDirectSrc(r)));
      const pending   = sumQty(mine.filter(r => r.payStatus === '미입금' || r.payStatus === '현장결제예정'));
      const external  = sumQty(mine.filter(r => r.payStatus === '입금확인' && !isDirectSrc(r)));
      return { ...s, bookedConfirmed: confirmed, bookedPending: pending, bookedExternal: external, booked: confirmed + pending };
    });

    const [performances, defaultPid] = await Promise.all([listPerformances(), getDefaultPid()]);

    return res.status(200).json({
      pid, performances, defaultPid,
      reservations, sessions: sessionsWithBooked, presets, performance, seatAlloc,
    });
  }

  if (req.method !== 'POST')
    return res.status(405).json({ error: 'Method not allowed' });

  // ── 입금 확인 처리 ──────────────────────────────────────
  if (action === 'confirmPayment') {
    const { resNum } = payload;
    const reservation = await db.findReservation(resNum);
    if (!reservation)
      return res.status(404).json({ success: false, message: '예약을 찾을 수 없습니다.' });

    await db.updateReservation(resNum, {
      payStatus:   '입금확인',
      processedAt: new Date().toISOString(),
    });

    const perf      = await db.getPerformance();
    const ticketUrl = generateTicketUrl(resNum, reservation, perf);

    let sent = false, sendErr = '';
    try {
      sent = await sendTicketAlimtalk({
        customText:   perf.tpl02     || '',
        btn1Name:     perf.tplBtn02_1 || '',
        templateCode: perf.tplCode02 || '',
        name:      reservation.name,
        phone:     reservation.phone,
        resNum,
        session:   reservation.session,
        quantity:  reservation.quantity,
        needProof: reservation.needProof,
        perfName:  perf.name || '공연',
        ticketUrl,
      });
    } catch(alimErr) {
      console.error('티켓 알림톡 오류 (입금확인은 완료됨):', alimErr.message);
      sendErr = '실패 · 오류: ' + alimErr.message;
    }
    try { await db.addLog({ resNum, name: reservation.name, phone: reservation.phone, type: '티켓발송', result: sendErr || alimResult(sent, reservation.phone) }); } catch(e) {}
    return res.status(200).json({ success: true, ticketUrl });
  }

  // ── 예약 취소 ────────────────────────────────────────────
  if (action === 'cancel') {
    const { resNum, silent } = payload;
    const reservation = await db.findReservation(resNum);
    if (!reservation) return res.status(404).json({ success: false });

    await db.updateReservation(resNum, { payStatus: '관리자취소' });

    // 취소 시 항상 좌석 복구
    if (!reservation.payStatus.includes('취소')) {
      await db.decrementBooked(reservation.sessionId, reservation.quantity);
    }

    // 고객 취소 완료 알림톡 (silent=true이면 발송 안 함)
    if (!silent && reservation.phone) {
      try {
        const perf = await db.getPerformance();
        const ok = await sendCancelCompleteAlimtalk({
          customText:   perf.tpl05     || '',
          templateCode: perf.tplCode05 || '',
          name:    reservation.name,
          phone:   reservation.phone,
          resNum,
          session: reservation.session,
          perfName: perf.name || '공연',
        });
        try { await db.addLog({ resNum, name: reservation.name, phone: reservation.phone, type: '취소완료알림', result: alimResult(ok, reservation.phone) }); } catch(e) {}
      } catch(e) {
        console.error('취소 완료 알림 오류:', e.message);
        try { await db.addLog({ resNum, name: reservation.name, phone: reservation.phone, type: '취소완료알림', result: '실패 · 오류: ' + e.message }); } catch(_) {}
      }
    }

    return res.status(200).json({ success: true });
  }

  // ── 변경 알림 재발송 ─────────────────────────────────────
  if (action === 'resendChange') {
    const { resNum } = payload;
    const reservation = await db.findReservation(resNum);
    if (!reservation) return res.status(404).json({ success: false, message: '예약을 찾을 수 없습니다.' });

    const perf = await db.getPerformance();
    let sent = false;
    try {
      sent = await sendChangeCompleteAlimtalk({
        customText:   perf.tpl04     || '',
        btn1Name:     perf.tplBtn04_1 || '',
        templateCode: perf.tplCode04 || '',
        name:     reservation.name,
        phone:    reservation.phone,
        resNum,
        session:  reservation.session,
        quantity: reservation.quantity,
        perfName: perf.name || '공연',
      });
    } catch(e) { console.error('변경 알림 재발송 오류:', e.message); }
    try { await db.addLog({ resNum, name: reservation.name, phone: reservation.phone, type: '변경알림재발송', result: alimResult(sent, reservation.phone) }); } catch(e) {}
    return res.status(200).json({ success: true, sent });
  }

  // ── 티켓 재발송 ──────────────────────────────────────────
  if (action === 'resendTicket') {
    const { resNum } = payload;
    console.log('[RESEND DEBUG] 재발송 시작:', resNum);

    const reservation = await db.findReservation(resNum);
    console.log('[RESEND DEBUG] 예약 조회:', reservation ? '✅ 있음' : '❌ 없음');
    console.log('[RESEND DEBUG] phone:', reservation?.phone || '❌ 없음');
    if (!reservation) return res.status(404).json({ success: false });

    const perf      = await db.getPerformance();
    const ticketUrl = generateTicketUrl(resNum, reservation, perf);
    console.log('[RESEND DEBUG] ticketUrl:', ticketUrl);
    console.log('[RESEND DEBUG] sendTicketAlimtalk 타입:', typeof sendTicketAlimtalk);

    let resent = false, resendErr = '';
    try {
      const result = await sendTicketAlimtalk({
        customText:   perf.tpl02     || '',
        btn1Name:     perf.tplBtn02_1 || '',
        templateCode: perf.tplCode02 || '',
        name:      reservation.name,
        phone:     reservation.phone,
        resNum,
        session:   reservation.session,
        quantity:  reservation.quantity,
        needProof: reservation.needProof,
        perfName:  perf.name || '공연',
        ticketUrl,
      });
      console.log('[RESEND DEBUG] 발송 결과:', result);
      resent = !!result;
    } catch(alimErr) {
      console.error('[RESEND DEBUG] ❌ 예외:', alimErr.message);
      console.error('[RESEND DEBUG] 스택:', alimErr.stack);
      resendErr = '실패 · 오류: ' + alimErr.message;
    }
    const resendResult = resendErr || alimResult(resent, reservation.phone);
    try { await db.addLog({ resNum, name: reservation.name, phone: reservation.phone, type: '티켓재발송', result: resendResult }); } catch(e) {}
    return res.status(200).json({ success: true, sent: resent, result: resendResult });
  }

  // ── 입장 처리 ────────────────────────────────────────────
  if (action === 'checkIn') {
    const { resNum } = payload;
    if (!resNum) return res.status(400).json({ success: false, message: '예약번호가 없습니다.' });
    const checked = payload.checked !== undefined ? Boolean(payload.checked) : true;
    try {
      const result = await db.updateReservation(resNum, {
        checkedIn:   checked,
        checkedInAt: checked ? new Date().toISOString() : null,
      });
      if (!result) return res.status(404).json({ success: false, message: `예약을 찾을 수 없습니다. (${resNum})` });
      return res.status(200).json({ success: true });
    } catch(e) {
      console.error('[checkIn] 오류:', resNum, e.message);
      return res.status(500).json({ success: false, message: '입장 처리 중 오류가 발생했습니다: ' + e.message });
    }
  }

  // ── 공연 설정 저장 ───────────────────────────────────────
  if (action === 'savePerformance') {
    const data = { ...(payload.data || {}) };
    data.resPrefix = String(data.resPrefix || '').trim().toUpperCase() || (await db.getPerformance()).resPrefix;
    if (!/^[A-Z]{2}$/.test(data.resPrefix))
      return res.status(400).json({ success: false, message: '예약번호 접두어는 영문 대문자 2자리여야 합니다.' });
    await db.savePerformance(data);
    return res.status(200).json({ success: true });
  }

  // ── 회차 추가/수정/삭제 ──────────────────────────────────
  if (action === 'addSession') {
    try {
      const sessions = await db.getSessions();
      sessions.push(payload.session);
      await db.saveSessions(sessions);
      return res.status(200).json({ success: true });
    } catch(e) {
      console.error('[addSession] Redis 오류:', e.message);
      return res.status(500).json({ success: false, message: 'Redis 저장 오류: ' + e.message });
    }
  }

  if (action === 'updateSession') {
    try {
      const sessions = await db.getSessions();
      const idx = sessions.findIndex(s => s.id === payload.session.id);
      if (idx === -1) return res.status(404).json({ success: false, message: '회차를 찾을 수 없습니다.' });
      sessions[idx] = { ...sessions[idx], ...payload.session };
      await db.saveSessions(sessions);
      return res.status(200).json({ success: true });
    } catch(e) {
      console.error('[updateSession] Redis 오류:', e.message);
      return res.status(500).json({ success: false, message: 'Redis 저장 오류: ' + e.message });
    }
  }

  if (action === 'deleteSession') {
    try {
      const sessions = await db.getSessions();
      await db.saveSessions(sessions.filter(s => s.id !== payload.id));
      return res.status(200).json({ success: true });
    } catch(e) {
      console.error('[deleteSession] Redis 오류:', e.message);
      return res.status(500).json({ success: false, message: 'Redis 저장 오류: ' + e.message });
    }
  }

  // ── 프리셋 저장/토글 ─────────────────────────────────────
  if (action === 'savePreset') {
    const presets = await db.getPresets();
    if (presets.some(p => p.name === payload.preset.name))
      return res.status(400).json({ success: false, message: '이미 존재하는 프리셋입니다.' });
    presets.push({ ...payload.preset, active: true });
    await db.savePresets(presets);
    return res.status(200).json({ success: true });
  }

  if (action === 'togglePreset') {
    const presets = await db.getPresets();
    const idx = presets.findIndex(p => p.name === payload.name);
    if (idx === -1) return res.status(404).json({ success: false });
    presets[idx].active = payload.active;
    await db.savePresets(presets);
    return res.status(200).json({ success: true });
  }

  // ── 직권 예약 추가 ──────────────────────────────────────────
  if (action === 'addManualReservation') {
    const { name, phone, email, sessionId, sessionLabel, ticketType, quantity, unitPrice, total, needProof, sendAlim, onSite, onSiteIssue } = payload;
    if (!name || !sessionId)
      return res.status(400).json({ success: false, message: '이름과 회차는 필수입니다.' });

    const now      = new Date();
    const perfCfg  = await db.getPerformance();
    const resNum   = await allocateResNum(pid, perfCfg.resPrefix);

    const reservation = {
      resNum, name, phone: phone||'', email: email||'',
      sessionId, session: sessionLabel,
      ticketType: ticketType||'초대권', quantity: quantity||1,
      unitPrice: unitPrice||0, total: total||0,
      needProof: needProof||false,
      onSiteIssue: !!onSiteIssue,   // 현장 발권 요청 (인원부에 배지)
      payStatus:  onSite ? '현장결제예정' : '입금확인',
      ticketSent: false, checkedIn: false,
      source: '직접',
      createdAt:  now.toISOString(),
      processedAt: onSite ? null : now.toISOString(),
      note: onSite ? '현장결제 예정 (관리자 등록)' : '관리자 직권 등록',
    };

    await db.addReservation(reservation);
    await db.incrementBooked(sessionId, quantity||1);

    // 알림톡 발송: 현장결제예정이면 발송하지 않음 (결과는 발송 기록에)
    let manualLog = sendAlim && !onSite ? (phone ? '' : '실패 · 연락처 없음') : '보내지 않음';
    if (sendAlim && phone && !onSite) {
      try {
        const perf = await db.getPerformance();
        const ticketUrl = generateTicketUrl(resNum, reservation, perf);
        const ok = await sendTicketAlimtalk({
          customText:   perf.tpl02     || '',
          btn1Name:     perf.tplBtn02_1 || '',
          templateCode: perf.tplCode02 || '',
          name, phone, resNum,
          session: sessionLabel,
          quantity: quantity||1,
          needProof: needProof||false,
          perfName: perf.name||'공연',
          ticketUrl,
        });
        manualLog = alimResult(ok, phone);
      } catch(e) { console.error('직권 등록 알림톡 오류:', e.message); manualLog = '실패 · 오류: ' + e.message; }
    }
    try { await db.addLog({ resNum, name, phone, type: '직권예약' + (onSite ? '(현장결제)' : ''), result: manualLog }); } catch(e) {}

    return res.status(200).json({ success: true, resNum, alim: manualLog });
  }

  // ── 개별 리마인드 발송 ───────────────────────────────────────
  if (action === 'sendReminder') {
    const { resNum } = payload;
    const reservation = await db.findReservation(resNum);
    if (!reservation) return res.status(404).json({ success: false, message: '예약을 찾을 수 없습니다.' });
    if (reservation.payStatus !== '입금확인')
      return res.status(400).json({ success: false, message: '입금확인 상태가 아닙니다.' });

    const perf = await db.getPerformance();
    const base = (process.env.TICKET_BASE_URL || 'https://ticket-alarm-manage.vercel.app/ticket.html').replace('/ticket.html', '');
    const ticketUrl = base + '/ticket.html?res=' + encodeURIComponent(resNum);

    let remResult;
    try {
      const ok = await sendReminderAlimtalk({
        customText:   perf.tpl03     || '',
        btn1Name:     perf.tplBtn03_1 || '',
        templateCode: perf.tplCode03 || '',
        name:     reservation.name,
        phone:    reservation.phone,
        resNum,
        session:  reservation.session,
        perfName: perf.name || '공연',
        ticketUrl,
      });
      remResult = alimResult(ok, reservation.phone);
    } catch(e) { console.error('리마인드 오류:', e.message); remResult = '실패 · 오류: ' + e.message; }
    try { await db.addLog({ resNum, name: reservation.name, phone: reservation.phone, type: '리마인드', result: remResult }); } catch(e) {}

    return res.status(200).json({ success: true, result: remResult });
  }

  // ── 회차 전체 리마인드 발송 ──────────────────────────────────
  if (action === 'sendReminderAll') {
    const { sessionId } = payload;
    const all  = await db.getReservations();
    const targets = all.filter(r => r.sessionId === sessionId && r.payStatus === '입금확인');
    if (!targets.length) return res.status(200).json({ success: true, count: 0 });

    const perf = await db.getPerformance();
    const base = (process.env.TICKET_BASE_URL || 'https://ticket-alarm-manage.vercel.app/ticket.html').replace('/ticket.html', '');

    let count = 0;
    for (const r of targets) {
      try {
        const ticketUrl = base + '/ticket.html?res=' + encodeURIComponent(r.resNum);
        const ok = await sendReminderAlimtalk({
          customText:   perf.tpl03     || '',
          btn1Name:     perf.tplBtn03_1 || '',
          templateCode: perf.tplCode03 || '',
          name:     r.name,
          phone:    r.phone,
          resNum:   r.resNum,
          session:  r.session,
          perfName: perf.name || '공연',
          ticketUrl,
        });
        if (ok) count++;
        try { await db.addLog({ resNum: r.resNum, name: r.name, phone: r.phone, type: '리마인드(회차 전체)', result: alimResult(ok, r.phone) }); } catch(e) {}
        // 발송 간격 0.5초 (솔라피 속도 제한)
        await new Promise(resolve => setTimeout(resolve, 500));
      } catch(e) { console.error('리마인드 오류:', r.resNum, e.message); }
    }

    return res.status(200).json({ success: true, count });
  }

  // ── 결제금액 변경 ────────────────────────────────────────
  if (action === 'changePrice') {
    const { resNum, newTotal } = payload;
    const total = parseInt(newTotal);
    if (isNaN(total) || total < 0) return res.status(400).json({ success: false, message: '올바른 금액을 입력해 주세요.' });

    const reservation = await db.findReservation(resNum);
    if (!reservation) return res.status(404).json({ success: false, message: '예약을 찾을 수 없습니다.' });

    const qty = reservation.quantity || 1;
    const unitPrice = Math.round(total / qty);
    await db.updateReservation(resNum, { total, unitPrice });
    try { await db.addLog({ resNum, name: reservation.name, phone: reservation.phone, type: '금액변경', result: `${reservation.total}→${total}원` }); } catch(e) {}

    return res.status(200).json({ success: true });
  }

  // ── 인원(매수) 변경 ──────────────────────────────────────
  if (action === 'changeQuantity') {
    const { resNum, newQuantity } = payload;
    const qty = parseInt(newQuantity);
    if (!qty || qty < 1) return res.status(400).json({ success: false, message: '올바른 매수를 입력해 주세요.' });

    const reservation = await db.findReservation(resNum);
    if (!reservation) return res.status(404).json({ success: false, message: '예약을 찾을 수 없습니다.' });

    const diff = qty - (reservation.quantity || 0);
    if (diff > 0) {
      await db.incrementBooked(reservation.sessionId, diff);
    } else if (diff < 0) {
      await db.decrementBooked(reservation.sessionId, Math.abs(diff));
    }

    const newTotal = Math.round((reservation.unitPrice || 0) * qty);
    await db.updateReservation(resNum, { quantity: qty, total: newTotal, changeRequest: null });

    // 고객 변경완료 알림톡 + 변경티켓 발송
    let alimSent = false;
    if (reservation.phone) {
      try {
        const perf = await db.getPerformance();
        alimSent = await sendChangeCompleteAlimtalk({
          customText:   perf.tpl04      || '',
          btn1Name:     perf.tplBtn04_1 || '',
          templateCode: perf.tplCode04  || '',
          name: reservation.name, phone: reservation.phone, resNum,
          session: reservation.session, quantity: qty,
          perfName: perf.name || '공연',
        });
      } catch(e) {
        console.error('변경완료 알림 오류(인원):', e.message);
      }
    }
    try { await db.addLog({ resNum, name: reservation.name, phone: reservation.phone, type: '인원변경', result: `${reservation.quantity}→${qty}매 · ${reservation.phone ? alimResult(alimSent, reservation.phone) : '-'}` }); } catch(e) {}

    return res.status(200).json({ success: true });
  }

  // ── 신청 무시 ────────────────────────────────────────────
  if (action === 'dismissRequest') {
    const { resNum } = payload;
    await db.updateReservation(resNum, { changeRequest: null });
    return res.status(200).json({ success: true });
  }

  // ── 회차 변경 (관리자 직권) ─────────────────────────────
  if (action === 'changeSession') {
    const { resNum, newSessionId, newSessionLabel } = payload;
    const reservation = await db.findReservation(resNum);
    if (!reservation) return res.status(404).json({ success: false, message: '예약을 찾을 수 없습니다.' });

    // 기존 회차 좌석 복구
    if (reservation.payStatus === '입금확인' || reservation.payStatus === '미입금') {
      await db.decrementBooked(reservation.sessionId, reservation.quantity);
    }
    // 새 회차 좌석 추가
    await db.incrementBooked(newSessionId, reservation.quantity);

    await db.updateReservation(resNum, {
      sessionId: newSessionId,
      session:   newSessionLabel,
      changeRequest: null,
    });
    // 고객 변경완료 알림톡 + 변경티켓 발송
    let alimSentSession = false;
    if (reservation.phone) {
      try {
        const perf = await db.getPerformance();
        alimSentSession = await sendChangeCompleteAlimtalk({
          customText:   perf.tpl04      || '',
          btn1Name:     perf.tplBtn04_1 || '',
          templateCode: perf.tplCode04  || '',
          name: reservation.name, phone: reservation.phone, resNum,
          session: newSessionLabel, quantity: reservation.quantity,
          perfName: perf.name || '공연',
        });
      } catch(e) {
        console.error('변경완료 알림 오류(회차):', e.message);
      }
    }
    try { await db.addLog({ resNum, name: reservation.name, phone: reservation.phone, type: '회차변경', result: `${reservation.session}→${newSessionLabel} · ${reservation.phone ? alimResult(alimSentSession, reservation.phone) : '-'}` }); } catch(e) {}

    return res.status(200).json({ success: true });
  }

  // ── 프리셋 이름 변경 + 기존 예약 ticketType 동기화 ────────
  if (action === 'syncPresetName') {
    const { oldName, newName } = payload;
    if (!oldName || !newName) return res.status(400).json({ success: false });
    const all = await db.getReservations();
    let count = 0;
    for (const r of all) {
      if (r.ticketType === oldName) {
        await db.updateReservation(r.resNum, { ticketType: newName });
        count++;
      }
    }
    return res.status(200).json({ success: true, count });
  }

  // ── 알 수 없는 권종 예약 조회 ────────────────────────────
  if (action === 'getUnknownTicketTypes') {
    const all     = await db.getReservations();
    const presets = await db.getPresets();
    const names   = new Set(presets.map(p => p.name));
    const unknown = all.filter(r => r.ticketType && !names.has(r.ticketType));
    return res.status(200).json({ success: true, reservations: unknown });
  }

  // ── 예약 권종 수동 수정 ──────────────────────────────────
  if (action === 'fixTicketType') {
    const { resNum, newTicketType } = payload;
    if (!resNum || !newTicketType) return res.status(400).json({ success: false });
    await db.updateReservation(resNum, { ticketType: newTicketType });
    return res.status(200).json({ success: true });
  }

  // ── 예약 삭제 (DB에서 완전 제거) ─────────────────────────
  if (action === 'deleteReservation') {
    const { resNum } = payload;
    const reservation = await db.findReservation(resNum);
    if (!reservation) return res.status(404).json({ success: false, message: '예약을 찾을 수 없습니다.' });

    // 취소 상태가 아니면 삭제 거부
    if (!reservation.payStatus.includes('취소')) {
      return res.status(400).json({ success: false, message: '취소된 예약만 삭제할 수 있습니다.' });
    }
    await db.deleteReservation(resNum);
    return res.status(200).json({ success: true });
  }

  // ── 판매처별 배정 좌석수 저장 ────────────────────────────
  if (action === 'saveSeatAlloc') {
    await db.saveSeatAlloc(payload.seatAlloc || {});
    return res.status(200).json({ success: true });
  }

  // ── 전체 데이터 백업 ─────────────────────────────────────
  if (action === 'backup') {
    const [reservations, sessions, presets, performance, locks] = await Promise.all([
      db.getReservations(),
      db.getSessions(),
      db.getPresets(),
      db.getPerformance(),
      db.getLocks(),
    ]);
    return res.status(200).json({
      success: true,
      data: {
        exportedAt: new Date().toISOString(),
        pid,
        reservations,
        sessions,
        presets,
        performance,
        locks,
      },
    });
  }


  // ── 선점(lock) 전체 초기화 ──────────────────────────────────
  if (action === 'clearLocks') {
    await db.clearLocks();
    return res.status(200).json({ success: true });
  }

  // ── 새 공연 초기화 ────────────────────────────────────────
  if (action === 'resetPerformance') {
    const { keepPresets = true, keepPerformance = true } = payload;

    // 현재 회차 ID 목록 확보 (seats:* 키 삭제용)
    const sessions = await db.getSessions();
    const sessionIds = sessions.map(s => s.id);

    await Promise.all([
      db.clearReservations(),
      db.clearSessions(),
      db.clearLocks(),
      db.clearSeatsForSessions(sessionIds),
    ]);

    if (!keepPresets)     await db.savePresets([]);
    if (!keepPerformance) {
      const cur = await db.getPerformance();
      await db.savePerformance({ ...emptyPerformance(), name: cur.name, resPrefix: cur.resPrefix });
    }

    return res.status(200).json({ success: true });
  }

  // deletePreset
  if (action === 'deletePreset') {
    const presets = await db.getPresets();
    await db.savePresets(presets.filter(p => p.name !== payload.name));
    return res.status(200).json({ success: true });
  }
  // reorderPresets
  if (action === 'reorderPresets') {
    if (Array.isArray(payload.presets)) await db.savePresets(payload.presets);
    return res.status(200).json({ success: true });
  }

  // ── 인원부에서 네이버·인터파크 예약 손으로 고치기 (이름·연락처·권종·매수·금액, 알림톡 없음) ──
  if (action === 'editReservation') {
    const { resNum } = payload;
    const r = await db.findReservation(resNum);
    if (!r) return res.status(404).json({ success: false, message: '예약을 찾을 수 없습니다.' });
    // 외부 판매처(네이버·인터파크)에서 가져온 예약만 — 우리 시스템 예약은 예매 관리자에서 고친다
    if (r.source !== '네이버' && r.source !== '인터파크')
      return res.status(400).json({ success: false, message: '우리 예매 시스템 예약은 예매 관리자에서 고쳐 주세요.' });
    const name = String(payload.name ?? r.name).trim();
    if (!name) return res.status(400).json({ success: false, message: '이름을 입력해 주세요.' });
    const quantity = parseInt(payload.quantity ?? r.quantity);
    const total    = parseInt(payload.total ?? r.total);
    if (!quantity || quantity < 1) return res.status(400).json({ success: false, message: '매수는 1 이상이어야 합니다.' });
    if (isNaN(total) || total < 0)  return res.status(400).json({ success: false, message: '올바른 금액을 입력해 주세요.' });
    const next = {
      name,
      phone:      (String(payload.phone ?? '').trim()) || (r.phone === '-' ? '-' : ''),   // 비우면 '-'였던 건 '-' 그대로
      ticketType: String(payload.ticketType ?? r.ticketType ?? '').trim() || r.ticketType,
      quantity, total, unitPrice: Math.round(total / quantity),
    };
    // 매수가 바뀌면 회차 판매 수도 맞춘다 (취소된 예약은 제외)
    const diff = quantity - (r.quantity || 0);
    if (diff && !String(r.payStatus || '').includes('취소') && r.sessionId) {
      if (diff > 0) await db.incrementBooked(r.sessionId, diff); else await db.decrementBooked(r.sessionId, -diff);
    }
    await db.updateReservation(resNum, next);
    const changes = [];
    if (r.name !== next.name) changes.push(`이름 ${r.name}→${next.name}`);
    const ph = v => (v && v !== '-' ? v : '');
    if (ph(r.phone) !== ph(next.phone)) changes.push(`연락처 ${r.phone || '-'}→${next.phone || '-'}`);
    if (r.ticketType !== next.ticketType) changes.push(`권종 ${r.ticketType}→${next.ticketType}`);
    if (r.quantity !== quantity) changes.push(`${r.quantity}→${quantity}매`);
    if (r.total !== total) changes.push(`${r.total}→${total}원`);
    try { if (changes.length) await db.addLog({ resNum, name: next.name, phone: next.phone, type: '인원부 수정', result: changes.join(', ') }); } catch(e) {}
    return res.status(200).json({ success: true });
  }

  // ── 발송 기록에서 알림톡 다시 보내기 ─────────────────────
  // kind: reservation(예약 접수·입금 안내) / ticket(티켓) / change(변경 완료) / cancel(취소 완료) / reminder(리마인드)
  if (action === 'resendAlim') {
    const { resNum, kind } = payload;
    const r = await db.findReservation(resNum);
    if (!r) return res.status(404).json({ success: false, message: '예약을 찾을 수 없습니다.' });
    if (!r.phone || r.phone === '-') return res.status(400).json({ success: false, message: '연락처가 없는 예약이에요.' });
    const perf = await db.getPerformance();
    const base = (process.env.TICKET_BASE_URL || 'https://ticket-alarm-manage.vercel.app/ticket.html').replace('/ticket.html', '');
    const common = { name: r.name, phone: r.phone, resNum, session: r.session, perfName: perf.name || '공연' };
    const LABEL = { reservation: '예약확인', ticket: '티켓발송', change: '변경완료알림', cancel: '취소완료알림', reminder: '리마인드' };
    if (!LABEL[kind]) return res.status(400).json({ success: false, message: '다시 보낼 수 없는 기록이에요.' });
    let ok = false, result;
    try {
      if (kind === 'reservation') ok = await sendReservationAlimtalk({ ...common,
        customText: perf.tpl01 || '', btn1Name: perf.tplBtn01_1 || '', btn2Name: perf.tplBtn01_2 || '', templateCode: perf.tplCode01 || '',
        ticketType: r.ticketType, quantity: r.quantity, total: r.total,
        account: perf.account || '', accountHolder: perf.accountHolder || '', kakaopayLink: perf.kakaopayLink || '',
        cancelUrl: base + '/cancel.html' });
      if (kind === 'ticket') ok = await sendTicketAlimtalk({ ...common,
        customText: perf.tpl02 || '', btn1Name: perf.tplBtn02_1 || '', templateCode: perf.tplCode02 || '',
        quantity: r.quantity, needProof: r.needProof, ticketUrl: generateTicketUrl(resNum, r, perf) });
      if (kind === 'change') ok = await sendChangeCompleteAlimtalk({ ...common,
        customText: perf.tpl04 || '', btn1Name: perf.tplBtn04_1 || '', templateCode: perf.tplCode04 || '', quantity: r.quantity });
      if (kind === 'cancel') ok = await sendCancelCompleteAlimtalk({ ...common,
        customText: perf.tpl05 || '', templateCode: perf.tplCode05 || '' });
      if (kind === 'reminder') ok = await sendReminderAlimtalk({ ...common,
        customText: perf.tpl03 || '', btn1Name: perf.tplBtn03_1 || '', templateCode: perf.tplCode03 || '',
        ticketUrl: base + '/ticket.html?res=' + encodeURIComponent(resNum) });
      result = alimResult(ok, r.phone);
    } catch(e) { result = '실패 · 오류: ' + e.message; }
    try { await db.addLog({ resNum, name: r.name, phone: r.phone, type: LABEL[kind] + '(재발송)', result }); } catch(e) {}
    return res.status(200).json({ success: true, sent: ok, result });
  }

  // ── 예약자 이름 변경 (알림톡 없음, 기록 남김) ─────────────
  if (action === 'changeName') {
    const { resNum } = payload;
    const name = String(payload.name || '').trim();
    if (!name) return res.status(400).json({ success: false, message: '이름을 입력해 주세요.' });
    const r = await db.findReservation(resNum);
    if (!r) return res.status(404).json({ success: false, message: '예약을 찾을 수 없습니다.' });
    await db.updateReservation(resNum, { name });
    try { await db.addLog({ resNum, name, phone: r.phone, type: '이름변경', result: `${r.name}→${name}` }); } catch(e) {}
    return res.status(200).json({ success: true });
  }

  // ── 현장 발권 요청 표시 켜기/끄기 ─────────────────────────
  if (action === 'setOnSiteIssue') {
    const { resNum } = payload;
    const r = await db.findReservation(resNum);
    if (!r) return res.status(404).json({ success: false, message: '예약을 찾을 수 없습니다.' });
    await db.updateReservation(resNum, { onSiteIssue: !!payload.on });
    return res.status(200).json({ success: true });
  }

  if (action === 'updatePhone') {
    const { resNum, phone } = payload;
    const reservation = await db.findReservation(resNum);
    if (!reservation) return res.status(404).json({ success: false, message: '예약을 찾을 수 없습니다.' });
    await db.updateReservation(resNum, { phone: phone || '' });
    try { await db.addLog({ resNum, name: reservation.name, phone: reservation.phone, type: '연락처변경', result: `${reservation.phone||'-'}→${phone||'-'}` }); } catch(e) {}
    return res.status(200).json({ success: true });
  }

  if (action === 'getLogs') {
    const logs = await db.getLogs();
    return res.status(200).json({ success: true, logs });
  }

  return res.status(400).json({ error: 'unknown action' });
}

// ── 티켓 URL 생성 ─────────────────────────────────────────

function generateTicketUrl(resNum, r, perf) {
  // 버튼 URL 300자 제한으로 예약번호만 파라미터로 전달
  const base = (process.env.TICKET_BASE_URL || '').replace('/ticket.html', '');
  return `${base}/ticket.html?res=${encodeURIComponent(resNum)}`;
}
