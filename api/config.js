// api/config.js — 예매 페이지용 공개 설정 조회
// GET /api/config?p={공연ID}   (p 없으면 기본 공연)

import { perfDb, resolvePid, listPerformances } from '../lib/db.js';
import { homepageUrlFor } from '../lib/homepage.js';
import { perfBookingStatus } from '../lib/booking-status.js';

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (req.method !== 'GET') return res.status(405).end();

  const pid = await resolvePid(req);
  if (!pid) return res.status(404).json({ error: '공연을 찾을 수 없습니다.' });
  const db = perfDb(pid);

  const [sessions, presets, performance, reservations, list] = await Promise.all([
    db.getSessions(),
    db.getPresets(),
    db.getPerformance(),
    db.getReservations(),
    listPerformances(),
  ]);
  // 실제 예매 상태 (보관 → 마감, 오픈 일시가 지난 '오픈 예정' → 예매 중)
  performance.open = perfBookingStatus(performance, { archived: list.find(p => p.id === pid)?.archived });

  // 공연 N시간 전 자동 마감 (관리자 → 예매 설정 '예매 마감', 없으면 3시간)
  const cutoffSetting = Number(performance.bookingCutoffHours);
  const CUTOFF_HOURS = Number.isFinite(cutoffSetting) && cutoffSetting >= 0 ? cutoffSetting : 3;
  const now = Date.now();

  function isClosedByTime(s) {
    if (!s.date || !s.time) return false;
    const [h, m] = s.time.split(":").map(Number);
    const perf   = new Date(s.date + "T" + String(h).padStart(2,"0") + ":" + String(m).padStart(2,"0") + ":00+09:00");
    return now >= perf.getTime() - CUTOFF_HOURS * 60 * 60 * 1000;
  }

  function getClosesAt(s) {
    if (!s.date || !s.time) return null;
    const [h, m] = s.time.split(":").map(Number);
    const perf   = new Date(s.date + "T" + String(h).padStart(2,"0") + ":" + String(m).padStart(2,"0") + ":00+09:00");
    return perf.getTime() - CUTOFF_HOURS * 60 * 60 * 1000;
  }

  // 지난 날짜 회차 제거 (공연일이 오늘 이전이면 목록에서 제외)
  const todayStr = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Seoul' }))
    .toISOString().slice(0, 10);
  const upcomingSessions = sessions.filter(s => s.date >= todayStr);

  // 회차별 잔여석 계산 (실제 예약 기록 기준)
  const sessionsWithRemain = upcomingSessions.map(s => {
      const isDirectSrc = r => !r.source || r.source === '직접';
      const booked = reservations
        .filter(r => r.sessionId === s.id && (
          (r.payStatus === '입금확인' && isDirectSrc(r)) ||
          r.payStatus === '미입금' ||
          r.payStatus === '현장결제예정'
        ))
        .reduce((sum, r) => sum + (r.quantity || 0), 0);
      const remain = Math.max(0, s.seats - booked);
      const timeClosed = isClosedByTime(s);
      // 관리자 수동 마감 or 시간 마감이면 closed
      const effectiveStatus = (s.status === "closed" || timeClosed) ? "closed" : s.status;
      return { ...s, booked, remain, status: effectiveStatus, timeClosed, closesAt: getClosesAt(s) };
    });

  // 날짜/시간 순으로 정렬
  sessionsWithRemain.sort((a, b) => {
    const at = new Date(a.date + 'T' + (a.time||'00:00'));
    const bt = new Date(b.date + 'T' + (b.time||'00:00'));
    return at - bt;
  });

  // 취소/변경 정책 마감 시각 계산 헬퍼 (각 회차 기준)
  function deadlineTs(sessionDate, sessionTime, daysBeforePerf, hour) {
    if (daysBeforePerf === -1) return null; // 제한 없음
    const [h, m] = sessionTime.split(':').map(Number);
    const perfDate = new Date(sessionDate + 'T' + String(h).padStart(2,'0') + ':' + String(m).padStart(2,'0') + ':00+09:00');
    const deadline = new Date(perfDate);
    deadline.setDate(deadline.getDate() - daysBeforePerf);
    deadline.setHours(hour, 0, 0, 0);
    return deadline.getTime();
  }

  // 극단 홈페이지에 같은 공연(제목·기간)이 있으면 상세 페이지 링크
  const homepageUrl = await homepageUrlFor(pid, performance.name, sessions);

  return res.status(200).json({
    pid,
    homepageUrl,
    serverNow: Date.now(), // 오픈 카운트다운을 서버 시각 기준으로 맞추기 위함
    performance,
    sessions: sessionsWithRemain,
    presets:  presets.filter(p => p.active),
    account:       performance.account       || '',
    accountHolder: performance.accountHolder || '',
  });
}
