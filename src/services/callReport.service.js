// NEW FILE: src/services/callReport.service.js
// Builds the data for the call-logs page: filtered + paginated calls, KPIs, daily / hourly charts and a cost split per tool.
import prisma from '../config/prisma.js';

const IST_OFFSET_MS = 330 * 60 * 1000;
const SUMMARY_ROW_CAP = 20000; // totals are computed from at most this many calls (meta.summaryTruncated tells the UI)
const MAX_DAYS = 366;

const toIstDay = (d) => new Date(d.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
const istHour = (d) => new Date(d.getTime() + IST_OFFSET_MS).getUTCHours();
const isYmd = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
const dayStart = (ymd) => new Date(`${ymd}T00:00:00+05:30`);
const dayEnd = (ymd) => new Date(`${ymd}T23:59:59.999+05:30`);
const addDays = (ymd, n) => new Date(new Date(`${ymd}T00:00:00Z`).getTime() + n * 86400000).toISOString().slice(0, 10);
const r4 = (n) => Number((Number(n) || 0).toFixed(4));
const emptyTools = () => ({ llm: 0, tts: 0, stt: 0, telephony: 0, other: 0 });

// One call's cost split per tool. Calls saved before the split existed have no breakdown: all their cost goes to "other".
const toolsOf = (c) => {
  const b = c.costBreakdown && typeof c.costBreakdown === 'object' ? c.costBreakdown : null;
  const t = emptyTools();
  t.llm = Number(b?.llm) || 0;
  t.tts = Number(b?.tts) || 0;
  t.stt = Number(b?.stt) || 0;
  t.telephony = Number(c.telephonyCostInr) || 0;
  const total = Number(c.estimatedCostInr) || 0;
  t.other = Math.max(0, total - (t.llm + t.tts + t.stt + t.telephony));
  return t;
};

const endKindOf = (notes) => {
  const n = String(notes || '').toLowerCase();
  if (!n) return 'caller_hung_up';
  if (n.includes('transferred')) return 'transferred';
  if (n.includes('auto-cut') || n.includes('max call duration')) return 'auto_cut';
  if (n.includes('voicemail') || n.includes('automated')) return 'voicemail';
  if (n.includes('script')) return 'ended_by_agent';
  return 'other';
};

// Voicemail / recorded messages connect (and cost money) but no person was reached
const isMachine = (c) => /voicemail|automated message/i.test(c.notes || '');
const isAnswered = (c) => c.status === 'COMPLETED' && (c.durationSec || 0) > 0 && !isMachine(c);
const bump = (map, key, by = 1, cost = 0) => {
  const cur = map.get(key) || { name: key, count: 0, cost: 0 };
  cur.count += by;
  cur.cost += cost;
  map.set(key, cur);
};
const toList = (map) => [...map.values()].map((x) => ({ ...x, cost: r4(x.cost) })).sort((a, b) => b.count - a.count);

export const buildCallReport = async (tenantId, q = {}) => {
  const today = toIstDay(new Date());
  let startDate = isYmd(q.startDate) ? q.startDate : addDays(today, -29);
  let endDate = isYmd(q.endDate) ? q.endDate : today;
  if (startDate > endDate) [startDate, endDate] = [endDate, startDate];
  if (addDays(startDate, MAX_DAYS) < endDate) startDate = addDays(endDate, -MAX_DAYS);

  const page = Math.max(1, parseInt(q.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(q.limit, 10) || 20));
  const sortOrder = q.sortOrder === 'asc' ? 'asc' : 'desc';
  const search = String(q.search || '').trim();

  // filters shared by the table AND the charts / totals
  const base = {
    tenantId,
    createdAt: { gte: dayStart(startDate), lte: dayEnd(endDate) },
    ...(q.initiatedByAdminId && { initiatedByAdminId: String(q.initiatedByAdminId) }),
    ...(q.externalCustomerId && { externalCustomerId: String(q.externalCustomerId) }),
    ...(q.batchId && { batchId: String(q.batchId) }),
    ...(q.agentId && { agentId: String(q.agentId) }),
    ...(q.mode && { mode: String(q.mode) }),
    ...(search && {
      OR: [
        { recipientName: { contains: search } },
        { recipientPhone: { contains: search } },
        { batchName: { contains: search } },
        { initiatedByAdminName: { contains: search } },
        { agent: { name: { contains: search } } },
      ],
    }),
  };
  // the status tab only filters the table, not the KPIs / charts
  const tableWhere = { ...base, ...(q.status && q.status !== 'ALL' && { status: String(q.status) }) };

  const [total, pageRows, rows] = await Promise.all([
    prisma.outreachCallLog.count({ where: tableWhere }),
    prisma.outreachCallLog.findMany({
      where: tableWhere,
      include: { agent: { select: { id: true, name: true } } },
      orderBy: { createdAt: sortOrder },
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.outreachCallLog.findMany({
      where: base,
      select: {
        status: true, durationSec: true, estimatedCostInr: true, costBreakdown: true, telephonyCostInr: true,
        createdAt: true, mode: true, notes: true, agentId: true, agent: { select: { name: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: SUMMARY_ROW_CAP,
    }),
  ]);

  // ---- totals, charts, breakdowns (one pass) ----
  const days = new Map();
  for (let d = startDate, i = 0; d <= endDate && i <= MAX_DAYS; d = addDays(d, 1), i++) {
    days.set(d, { date: d, calls: 0, answered: 0, notAnswered: 0, talkSeconds: 0, billableMinutes: 0, cost: 0, byTool: emptyTools() });
  }
  const hours = Array.from({ length: 24 }, (_, h) => ({ hour: h, label: `${String(h).padStart(2, '0')}:00`, attempts: 0, answered: 0, pickupRate: 0 }));
  const statusMap = new Map(), modeMap = new Map(), agentMap = new Map(), endMap = new Map();
  const toolTotals = emptyTools();
  let telephonyTracked = false;
  const s = { totalCalls: 0, answered: 0, notAnswered: 0, inProgress: 0, talkSeconds: 0, billableMinutes: 0, totalCostInr: 0, longestCallSeconds: 0 };

  for (const c of rows) {
    const cost = Number(c.estimatedCostInr) || 0;
    const tools = toolsOf(c);
    if (c.telephonyCostInr !== null && c.telephonyCostInr !== undefined) telephonyTracked = true;
    const answered = isAnswered(c);
    const dur = c.durationSec || 0;
    const mins = answered ? Math.ceil(dur / 60) : 0;

    s.totalCalls++;
    s.totalCostInr += cost;
    if (answered) { s.answered++; s.talkSeconds += dur; s.billableMinutes += mins; s.longestCallSeconds = Math.max(s.longestCallSeconds, dur); }
    else if (c.status === 'NO_ANSWER' || c.status === 'FAILED' || isMachine(c)) s.notAnswered++;
    else if (c.status === 'IN_PROGRESS' || c.status === 'QUEUED') s.inProgress++;

    for (const k of Object.keys(toolTotals)) toolTotals[k] += tools[k];

    const day = days.get(toIstDay(c.createdAt));
    if (day) {
      day.calls++;
      day.cost += cost;
      if (answered) { day.answered++; day.talkSeconds += dur; day.billableMinutes += mins; }
      else if (c.status === 'NO_ANSWER' || c.status === 'FAILED' || isMachine(c)) day.notAnswered++;
      for (const k of Object.keys(tools)) day.byTool[k] += tools[k];
    }
    // voicemail is not "answered", but its connected minutes are still billable
    if (isMachine(c)) {
      const machineMins = Math.ceil(dur / 60);
      s.billableMinutes += machineMins;
      if (day) day.billableMinutes += machineMins;
    }
    const hr = hours[istHour(c.createdAt)];
    hr.attempts++;
    if (answered) hr.answered++;

    bump(statusMap, c.status);
    bump(modeMap, c.mode);
    bump(agentMap, c.agent?.name || 'Default agent', 1, cost);
    if (answered) bump(endMap, endKindOf(c.notes));
  }

  for (const h of hours) h.pickupRate = h.attempts ? Math.round((h.answered / h.attempts) * 100) : 0;
  const fin = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, r4(v)]));

  const summary = {
    ...s,
    totalCostInr: r4(s.totalCostInr),
    pickupRate: s.totalCalls ? Math.round((s.answered / s.totalCalls) * 100) : 0,
    avgCallSeconds: s.answered ? Math.round(s.talkSeconds / s.answered) : 0,
    avgCostPerAnsweredCall: s.answered ? r4(s.totalCostInr / s.answered) : 0,
    costPerMinute: s.talkSeconds ? r4(s.totalCostInr / (s.talkSeconds / 60)) : 0,
  };

  return {
    success: true,
    summary,
    cost: { byTool: fin(toolTotals), telephonyTracked },
    daily: [...days.values()].map((d) => ({ ...d, cost: r4(d.cost), byTool: fin(d.byTool) })),
    hourly: hours,
    breakdowns: { status: toList(statusMap), mode: toList(modeMap), agents: toList(agentMap), endReasons: toList(endMap) },
    calls: pageRows.map(({ transcript, ...c }) => ({ ...c, turnCount: Array.isArray(transcript) ? transcript.length : 0 })),
    pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)), hasPrev: page > 1, hasNext: page * limit < total },
    meta: { generatedAt: new Date().toISOString(), summaryTruncated: rows.length >= SUMMARY_ROW_CAP, rowCap: SUMMARY_ROW_CAP, startDate, endDate },
  };
};