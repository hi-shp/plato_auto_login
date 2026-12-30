// Chrome may restore against the shorter, pre-calendar document and clamp a
// lower viewport. Correct that once, after the initial grid, for this same tab
// and page only. Never override a new navigation, fragment or user input.
const prepareCalendarViewport = prefix => {
  const controllers = prepareCalendarViewport.controllers ||= new Map();
  controllers.get(prefix)?.();
  const key = `${prefix}_calendar_viewport`;
  const navigation = performance.getEntriesByType('navigation')[0];
  const page = location.pathname + location.search;
  if (location.hash || [...new URLSearchParams(location.search).keys()].some(name =>
    /^(?:sesskey|token|access_token|id_token|password|ticket|samlresponse|code)$/i.test(name))) return null;
  let saved;
  try { saved = JSON.parse(sessionStorage.getItem(key) || 'null'); } catch (_) {}
  let pending = !!saved && saved.page === page && Number.isFinite(saved.x) && Number.isFinite(saved.y) &&
    saved.x >= 0 && saved.y >= 0 && Date.now() >= saved.at && Date.now() - saved.at < 86400000 &&
    (document.wasDiscarded || ['reload', 'back_forward'].includes(navigation?.type));
  let cancelled = false;
  let timer;
  const save = () => {
    clearTimeout(timer);
    if (pending) return;
    try { sessionStorage.setItem(key, JSON.stringify({ page, x: window.scrollX, y: window.scrollY, at: Date.now() })); } catch (_) {}
  };
  const onScroll = () => { clearTimeout(timer); timer = setTimeout(save, 150); };
  const cancel = event => {
    if (!event.isTrusted) return;
    if (event.type === 'keydown' && !['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) return;
    cancelled = true;
    pending = false;
  };
  const inputs = ['wheel', 'touchstart', 'pointerdown', 'keydown'];
  inputs.forEach(type => window.addEventListener(type, cancel, { passive: true }));
  window.addEventListener('scroll', onScroll, { passive: true });
  window.addEventListener('pagehide', save);
  const onVisibility = () => { if (document.hidden) save(); };
  document.addEventListener('visibilitychange', onVisibility);
  controllers.set(prefix, () => {
    clearTimeout(timer);
    cancelled = true;
    pending = false;
    inputs.forEach(type => window.removeEventListener(type, cancel));
    window.removeEventListener('scroll', onScroll);
    window.removeEventListener('pagehide', save);
    document.removeEventListener('visibilitychange', onVisibility);
  });
  return () => {
    const finish = () => requestAnimationFrame(() => requestAnimationFrame(() => {
      if (pending && !cancelled) window.scrollTo({ left: saved.x, top: saved.y, behavior: 'instant' });
      pending = false;
      inputs.forEach(type => window.removeEventListener(type, cancel));
      save();
    }));
    if (document.readyState === 'complete') finish();
    else window.addEventListener('load', finish, { once: true });
  };
};

const ensureMonthGridData = (data, fallbackYear, fallbackMonth) => {
  const now = new Date();
  const year = Number.isInteger(data.curYear) && data.curYear >= 1900 && data.curYear <= 9999
    ? data.curYear : fallbackYear || now.getFullYear();
  const month = Number.isInteger(data.curMonth) && data.curMonth >= 1 && data.curMonth <= 12
    ? data.curMonth : fallbackMonth || now.getMonth() + 1;
  const totalDays = new Date(year, month, 0).getDate();
  const existing = new Map();
  if (Array.isArray(data.days)) {
    data.days.forEach(day => {
      if (day && Number.isInteger(day.day) && day.day >= 1 && day.day <= totalDays && !existing.has(day.day)) {
        existing.set(day.day, day);
      }
    });
  }
  data.curYear = year;
  data.curMonth = month;
  data.days = Array.from({ length: totalDays }, (_, index) => {
    const day = index + 1;
    const date = new Date(year, month - 1, day);
    const cached = existing.get(day) || {};
    return { ...cached, day,
      isToday: year === now.getFullYear() && month === now.getMonth() + 1 && day === now.getDate(),
      isWeekend: date.getDay() === 0 || date.getDay() === 6,
      events: Array.isArray(cached.events) ? cached.events : [] };
  });
  data.activities = Array.isArray(data.activities) ? data.activities.filter(item => item && typeof item === 'object') : [];
  data.dayDueActivitiesMap = Object.fromEntries(
    Object.entries(data.dayDueActivitiesMap && typeof data.dayDueActivitiesMap === 'object' ? data.dayDueActivitiesMap : {})
      .filter(([day, items]) => Number(day) >= 1 && Number(day) <= totalDays && Array.isArray(items))
      .map(([day, items]) => [day, items.filter(item => item && typeof item === 'object')])
  );
  return data;
};

const compareCachedActivity = (a, b) => {
  if (typeof CalendarTime !== 'undefined') return CalendarTime.compare(a, b);
  const rank = { pending: 1, passed: 2, done: 3 };
  return (rank[a.statusType] || 4) - (rank[b.statusType] || 4) ||
    (a.dueDay || 0) - (b.dueDay || 0) || (a.title || '').localeCompare(b.title || '');
};

/* ==========================================================================
   PLATO CLEAN CALENDAR & DASHBOARD ENGINE (MINIMALIST & FIXED GRID)
   ========================================================================== */
const PlatoCalendar = {
  selectedDay: null,
  cachedData: null,
  viewYear: new Date().getFullYear(),
  viewMonth: new Date().getMonth() + 1,
  monthCache: {},
  monthCacheTimestamps: {},
  cachedStatusMap: null,
  cachedNameStatusMap: null,
  cachedCourses: null,
  navRequestId: 0,
  timeCache: {},
  timeRequests: new Map(),
  preciseRuns: new Map(),
  feedbackCache: {},

  WEEKDAYS_KO: ['일', '월', '화', '수', '목', '금', '토'],

  cleanCourseName(rawName) {
    if (!rawName) return '교과과정';
    let clean = rawName.replace(/^[0-9]+년\s+[0-9]+학기\s+교과과정\s+학부\s*/, '');
    clean = clean.replace(/\[?교과\]?\s*[-–:]?\s*/gi, '');
    clean = clean.replace(/\[?\d{4}[-~_]\d{1,2}학기\]?\s*[-–:]?\s*/g, '');
    clean = clean.replace(/\d{4}년\s*\d{1,2}학기\s*/g, '');
    clean = clean.replace(/\[(교과|학부|전공|교양)\]\s*[-–:]?\s*/gi, '');
    clean = clean.replace(/\bNEW\b/g, '');
    // 성 이름 중복 패턴 해결 (예: "권 권용인" -> "권용인", "신 신윤호" -> "신윤호", "박 박현" -> "박현", "이 이인원" -> "이인원")
    clean = clean.replace(/([가-힣]{1,2})\s+\1([가-힣]+)/g, '$1$2');
    return clean.replace(/\s+/g, ' ').trim();
  },

  getWeekdayStr(year, month, day) {
    if (!day) return '';
    const d = new Date(year, month - 1, day);
    return this.WEEKDAYS_KO[d.getDay()] || '';
  },

  formatPeriodText(parsedPeriod, year, month, startDay, dueDay) {
    if (parsedPeriod) {
      return parsedPeriod.replace(/(\d{1,2})월\s*(\d{1,2})일/g, (match, m, d) => {
        const mNum = parseInt(m, 10);
        const dNum = parseInt(d, 10);
        const w = this.getWeekdayStr(year, mNum, dNum);
        return `${mNum}월 ${dNum}일(${w})`;
      });
    }

    if (startDay && startDay !== dueDay) {
      const startW = this.getWeekdayStr(year, month, startDay);
      const dueW = this.getWeekdayStr(year, month, dueDay);
      return `${month}월 ${startDay}일(${startW}) ~ ${month}월 ${dueDay}일(${dueW})`;
    } else {
      const dueW = this.getWeekdayStr(year, month, dueDay);
      return `${month}월 ${dueDay}일(${dueW}) 마감`;
    }
  },

  checkIsCompleted(statusText, trElement) {
    const text = (statusText || trElement?.innerText || '').trim();
    if (!text) return false;

    // 1. 명백한 미완료/부정 키워드 우선 체크 -> 무조건 false (기존 "미완료".includes("완료") 버그 원천 해결)
    if (/미완료|미제출|미학습|미응시|미수강|결석|진행중|학습전|학습\s*전|미달|부족/.test(text)) {
      return false;
    }

    // 2. 결석/X 표시 체크 (단독 X 또는 결석 X)
    if (/\bX\b|[\u2715\u2716\u274C]/.test(text) && !/[O\u2B55]/.test(text)) {
      return false;
    }

    // 3. 진도율 체크 (예: 0%, 50%, 80% 등 100% 미만이면 미완료)
    const percentMatch = text.match(/(\d{1,3})\s*%/);
    if (percentMatch) {
      const pct = parseInt(percentMatch[1], 10);
      if (pct < 100) return false;
      if (pct >= 100) return true;
    }

    // 4. 완료/출석/제출 긍정 키워드 체크
    if (/제출\s*완료|학습\s*완료|응시\s*완료|출석|출석인정/.test(text)) {
      return true;
    }
    // "미"가 앞에 붙지 않은 순수 "완료"
    if (/(?:^|[^미])완료/.test(text)) {
      return true;
    }
    // 출석 인정 O 표시
    if (/\bO\b|[O⭕]/.test(text)) {
      return true;
    }

    // 5. DOM 클래스 체크 (녹색 성공 클래스 또는 빨간색 실패 클래스)
    if (trElement) {
      if (trElement.querySelector('.text-danger, .label-danger, .badge-danger, .danger')) {
        return false;
      }
      if (trElement.querySelector('.text-success, .label-success, .badge-success, .success, [src*="completion-auto-y"], [src*="completion-manual-y"]')) {
        return true;
      }
    }

    return false;
  },

  init() {
    if (window !== window.top) return;
    const path = window.location.pathname;
    if (!path.includes('/local/ubion/allcourse/regular/index.php') && !path.includes('/local/ubion/allcourse/')) return;

    // 팝업 설정(platoCalendarToggle) 확인 (기본값: true)
    chrome.storage.local.get(['platoCalendarToggle'], (res) => {
      if (res.platoCalendarToggle === false) return; // 캘린더 기능 OFF 설정 시 미표시

      // 중복 삽입 방지
      if (document.querySelector('#plato-calendar-widget')) return;

      this.mountWidgetSkeleton();
      this.loadCachedData();
    });

    // 팝업에서 실시간 온오프 토글 시 즉시 동적 반영
    if (!this._storageListenerRegistered) {
      this._storageListenerRegistered = true;
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area === 'local' && changes.platoCalendarToggle) {
          if (changes.platoCalendarToggle.newValue === false) {
            document.querySelector('#plato-calendar-widget')?.remove();
          } else {
            if (!document.querySelector('#plato-calendar-widget')) {
              this.mountWidgetSkeleton();
              this.loadCachedData();
            }
          }
        }
      });
    }
  },

  mountWidgetSkeleton() {
    const target = document.querySelector('.open-content') ||
                   document.querySelector('#region-main .allcourse-list')?.parentElement ||
                   document.querySelector('#region-main') ||
                   document.querySelector('#page-content');
    if (!target) {
      if (!this._mountRetries) this._mountRetries = 0;
      if (this._mountRetries < 30) {
        this._mountRetries++;
        setTimeout(() => {
          if (!document.querySelector('#plato-calendar-widget')) {
            this.mountWidgetSkeleton();
            this.loadCachedData();
          }
        }, 100);
      }
      return;
    }
    this._mountRetries = 0;

    const now = new Date();
    const defaultYear = now.getFullYear();
    const defaultMonth = now.getMonth() + 1;

    const widget = document.createElement('div');
    widget.id = 'plato-calendar-widget';
    widget.innerHTML = `
      <!-- 1. 맨 위 상단 헤더 바 -->
      <div class="plato-cal-top-bar" id="plato-cal-top-bar">
        <div class="plato-top-bar-left">
          <span class="plato-cal-brand-title" id="plato-cal-brand-title" title="달력 접기/펼치기">플라토 캘린더</span>
          <button type="button" class="plato-cal-toggle-btn" id="plato-cal-toggle-btn" title="달력 접기" aria-label="달력 접기/펼치기">
            <svg class="plato-toggle-triangle" viewBox="0 0 24 24" width="12" height="12" fill="currentColor" aria-hidden="true">
              <path d="M12 8l6 8H6l6-8z"/>
            </svg>
          </button>
        </div>
        <div class="plato-top-bar-right">
          <button type="button" class="plato-refresh-btn" id="plato-refresh-btn" title="일정 새로고침">
            <svg class="plato-btn-icon" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="margin-right: 5px;">
              <polyline points="23 4 23 10 17 10"></polyline>
              <polyline points="1 20 1 14 7 14"></polyline>
              <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"></path>
            </svg>
            <span id="plato-refresh-text">새로고침</span>
          </button>
        </div>
      </div>

      <!-- 2. 접히는 전체 영역 (월별 헤더, 그리드, 상세 패널) -->
      <div class="plato-cal-collapsible-body" id="plato-cal-collapsible-body">
        <div class="plato-cal-month-header">
          <div class="plato-cal-month-nav-container">
            <button type="button" class="plato-cal-month-nav-btn prev" id="plato-cal-prev-btn" title="이전 달">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                <polyline points="15 18 9 12 15 6"></polyline>
              </svg>
            </button>
            <div class="plato-cal-month-title-wrap">
              <span class="plato-cal-year" id="plato-cal-year-text">${defaultYear}년</span>
              <h2 class="plato-cal-month" id="plato-cal-month-text">${defaultMonth}월</h2>
            </div>
            <button type="button" class="plato-cal-month-nav-btn next" id="plato-cal-next-btn" title="다음 달">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                <polyline points="9 18 15 12 9 6"></polyline>
              </svg>
            </button>
          </div>
        </div>

        <!-- 고정 7열 대형 월간 캘린더 그리드 -->
        <div class="plato-cal-grid-card" id="plato-cal-grid-card">
          <div class="plato-cal-weekdays">
            <span>일</span><span>월</span><span>화</span><span>수</span><span>목</span><span>금</span><span>토</span>
          </div>
          <div class="plato-large-days-grid" id="plato-large-days-grid">
            <!-- 일자 셀들이 여기에 렌더링됨 -->
          </div>

          <!-- 갱신/동기화 중 상태 오버레이 (가볍고 미니멀한 인디케이터) -->
          <div class="plato-cal-loading-overlay" id="plato-cal-loading-overlay">
            <div class="plato-loading-bar"></div>
            <div class="plato-loading-dots" title="일정 갱신 중">
              <span></span>
              <span></span>
              <span></span>
            </div>
          </div>
        </div>

        <!-- 클릭 시 나타나는 특정 날짜 상세 활동 패널 (기본 숨김: 날짜 클릭 시 노출) -->
        <div class="plato-cal-detail-panel" id="plato-calendar-detail-panel" style="display: none;">
          <div class="plato-detail-header">
            <span class="plato-detail-title" id="plato-detail-title-text">일정 상세</span>
            <button type="button" class="plato-detail-close-btn" id="plato-detail-close-btn">닫기</button>
          </div>
          <div class="plato-detail-cards-grid" id="plato-detail-cards-grid"></div>
        </div>
      </div>
    `;

    this.finishViewportRestore = prepareCalendarViewport('plato');
    target.insertBefore(widget, target.firstChild);

    // 이벤트 바인딩: 새로고침 버튼 (버블링 방지)
    document.querySelector('#plato-refresh-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.handleManualRefresh();
    });

    // 월 이동 네비게이션 이벤트
    document.querySelector('#plato-cal-prev-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.prevMonth();
    });

    document.querySelector('#plato-cal-next-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.nextMonth();
    });

    // 상세 패널 닫기
    document.querySelector('#plato-detail-close-btn')?.addEventListener('click', () => {
      this.selectedDay = null;
      document.querySelectorAll('.plato-large-day-cell.selected').forEach(c => c.classList.remove('selected'));
      this.renderDetailPanel();
    });

    // 저장된 접기/펼치기 상태 복원
    chrome.storage.local.get(['platoCalendarCollapsed'], (res) => {
      if (res.platoCalendarCollapsed) {
        this.setCollapsed(true);
      }
    });

    // 달력 접기/펼치기 토글 (세모 버튼 및 브랜드명 클릭 시만 작동, 배경 클릭 오작동 방지)
    const toggleCollapse = (e) => {
      e.stopPropagation();
      const widgetEl = document.querySelector('#plato-calendar-widget');
      const isCurrentlyCollapsed = widgetEl?.classList.contains('collapsed');
      this.setCollapsed(!isCurrentlyCollapsed);
    };

    document.querySelector('#plato-cal-toggle-btn')?.addEventListener('click', toggleCollapse);
    document.querySelector('#plato-cal-brand-title')?.addEventListener('click', toggleCollapse);
  },

  setCollapsed(collapsed) {
    const widget = document.querySelector('#plato-calendar-widget');
    const toggleBtn = document.querySelector('#plato-cal-toggle-btn');
    if (!widget) return;

    if (collapsed) {
      widget.classList.add('collapsed');
      if (toggleBtn) toggleBtn.setAttribute('title', '달력 펼치기');
    } else {
      widget.classList.remove('collapsed');
      if (toggleBtn) toggleBtn.setAttribute('title', '달력 접기');
    }

    chrome.storage.local.set({ platoCalendarCollapsed: collapsed });
  },

  setLoading(isLoading) {
    const overlay = document.querySelector('#plato-cal-loading-overlay');
    if (!overlay) return;
    if (isLoading) {
      overlay.classList.add('active');
    } else {
      overlay.classList.remove('active');
    }
  },

  async prevMonth() {
    let y = this.viewYear;
    let m = this.viewMonth - 1;
    if (m < 1) {
      m = 12;
      y--;
    }
    await this.navigateToMonth(y, m);
  },

  async nextMonth() {
    let y = this.viewYear;
    let m = this.viewMonth + 1;
    if (m > 12) {
      m = 1;
      y++;
    }
    await this.navigateToMonth(y, m);
  },

  async navigateToMonth(year, month) {
    const reqId = ++this.navRequestId;
    this.viewYear = year;
    this.viewMonth = month;
    this.selectedDay = null;

    const yearEl = document.querySelector('#plato-cal-year-text');
    if (yearEl) yearEl.innerText = `${year}년`;

    const monthEl = document.querySelector('#plato-cal-month-text');
    if (monthEl) monthEl.innerText = `${month}월`;

    this.renderDetailPanel();

    const cacheKey = `${year}_${month}`;
    const hasCache = !!this.monthCache[cacheKey];

    if (hasCache) {
      // 1. 캐시가 있으면 지연 없이 즉시 렌더링하여 빠른 화면 전환
      this.cachedData = this.monthCache[cacheKey];
      this.render();

      // 캐시가 최근 60초 이내에 갱신되었으면 불필요한 백그라운드 재요청 생략
      const lastFetch = this.monthCacheTimestamps?.[cacheKey] || 0;
      if (Date.now() - lastFetch < 60000 && this.cachedData.timeEnriched) {
        return;
      }
    } else {
      // 2. 캐시가 아직 없으면 해당 월의 기본 날짜 그리드를 즉시 렌더링하고 로딩 오버레이 표시
      this.renderEmptyMonthGrid(year, month);
      this.setLoading(true);
    }

    try {
      // 백그라운드 최신 데이터 동기화 (Stale-While-Revalidate: 캐시가 있어도 최신 과제 확인)
      const { data, calDoc, statusMaps } = await this.fetchMonthCalendar(year, month);
      if (reqId === this.navRequestId && data) {
        this.cachedData = data;
        this.monthCache[cacheKey] = data;
        if (!this.monthCacheTimestamps) this.monthCacheTimestamps = {};
        this.monthCacheTimestamps[cacheKey] = Date.now();

        this.render();
        this.setLoading(false);
        chrome.storage.local.set({
          plato_calendar_months: this.monthCache,
          plato_calendar_month_timestamps: this.monthCacheTimestamps
        });

        await this.enrichMonthTimes(calDoc, statusMaps, year, month, reqId);
        if (reqId === this.navRequestId) this.syncSemesterMonthsInBackground();
      }
    } catch (err) {
      console.error('Failed to load month calendar:', err);
    } finally {
      if (reqId === this.navRequestId) {
        this.setLoading(false);
      }
    }
  },

  renderEmptyMonthGrid(year, month) {
    const totalDays = new Date(year, month, 0).getDate();
    const days = [];
    const now = new Date();
    for (let day = 1; day <= totalDays; day++) {
      const isToday = (year === now.getFullYear() && month === (now.getMonth() + 1) && day === now.getDate());
      const d = new Date(year, month - 1, day);
      const isWeekend = (d.getDay() === 0 || d.getDay() === 6);
      days.push({ day, isToday, isWeekend, events: [] });
    }
    this.cachedData = {
      curYear: year,
      curMonth: month,
      days,
      activities: [],
      dayDueActivitiesMap: {}
    };
    this.render();
  },

  loadCachedData() {
    chrome.storage.local.get(['plato_calendar_data', 'plato_calendar_months', 'plato_calendar_month_timestamps'], (res) => {
      if (chrome.runtime.lastError) return;

      if (res.plato_calendar_months) {
        this.monthCache = res.plato_calendar_months;
      }
      if (res.plato_calendar_month_timestamps) {
        this.monthCacheTimestamps = res.plato_calendar_month_timestamps;
      }

      const today = new Date();
      const currentMonthKey = `${today.getFullYear()}_${today.getMonth() + 1}`;
      this.viewYear = today.getFullYear();
      this.viewMonth = today.getMonth() + 1;

      // 1. 마지막 기록(캐시)이 있으면 즉시 그대로 렌더링하여 하얀 빈 화면 방지
      if (this.monthCache[currentMonthKey]) {
        this.cachedData = this.monthCache[currentMonthKey];
        this.render();
      } else if (res.plato_calendar_data) {
        this.cachedData = res.plato_calendar_data;
        this.render();
      } else {
        // 캐시 데이터가 전혀 없는 최초 접속 시에만 기본 빈 그리드 표시
        this.renderEmptyMonthGrid(this.viewYear, this.viewMonth);
      }

      // 2. 교과과정 페이지 접속 시 항상 자동으로 1회 새로고침 수행하여 최신 일정 동기화
      sessionStorage.removeItem('plato_need_calendar_refresh');
      this.fetchAndRefreshData();
    });
  },

  handleManualRefresh() {
    // 수동 새로고침 클릭 시 강좌 상태 및 캐시 타임스탬프를 초기화하여 전체 최신화
    this.cachedStatusMap = null;
    this.cachedNameStatusMap = null;
    // 60초 이내의 검증된 상세 시각은 재사용한다. 마감일 변경 시에는 별도로 무효화한다.
    this.cachedCourses = null;
    this.monthCacheTimestamps = {};
    this.fetchAndRefreshData();
  },

  cleanHtmlForParsing(html) {
    if (!html) return '';
    return html
      .replace(/<script\b[\s\S]*?<\/script>/gi, '')
      .replace(/<style\b[\s\S]*?<\/style>/gi, '')
      .replace(/<svg\b[\s\S]*?<\/svg>/gi, '');
  },

  async fetchWithTimeout(url, options = {}, timeoutMs = 8000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { ...options, credentials: 'same-origin', signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  },

  async fetchAndRefreshData() {
    const year = this.viewYear;
    const month = this.viewMonth;
    const reqId = ++this.navRequestId;
    const btn = document.querySelector('#plato-refresh-btn');
    if (btn) btn.disabled = true;

    // 기존 캐시나 렌더링 데이터가 있다면 화면을 하얗게 비우지 않고 그대로 유지
    // 데이터가 전혀 없을 때만 빈 기본 그리드를 렌더링
    const currentMonthKey = `${this.viewYear}_${this.viewMonth}`;
    if (this.monthCache[currentMonthKey]) {
      this.cachedData = this.monthCache[currentMonthKey];
    } else if (!this.cachedData || !this.cachedData.days || this.cachedData.curMonth !== this.viewMonth || this.cachedData.curYear !== this.viewYear) {
      this.renderEmptyMonthGrid(this.viewYear, this.viewMonth);
    }

    this.setLoading(true);

    try {
      // 병렬 최적화: 강좌별 활동 현황 조회와 월간 캘린더 조회를 동시에 실행(Promise.all)
      // 중복 호출 제거: 기존 2회 연속 실행되던 네트워크 요청을 1회로 통합하여 요청 수 50% 절감
      const [statusMaps, calDoc] = await Promise.all([
        this.fetchCourseStatuses(),
        this.fetchCalendarDoc(year, month)
      ]);
      if (reqId !== this.navRequestId || year !== this.viewYear || month !== this.viewMonth) return;
      this.invalidateChangedTimes(statusMaps);
      statusMaps.timeMap = this.timeCache;
      const data = this.parseCalendarDoc(calDoc, year, month, statusMaps);
      if (data && data.activities) {
        data.timeEnriched = false;
        this.cachedData = data;
        this.monthCache[`${year}_${month}`] = data;
        if (!this.monthCacheTimestamps) this.monthCacheTimestamps = {};
        const now = Date.now();
        this.monthCacheTimestamps[`${year}_${month}`] = now;

        chrome.storage.local.set({
          plato_calendar_data: data,
          plato_calendar_months: this.monthCache,
          plato_calendar_month_timestamps: this.monthCacheTimestamps,
          plato_calendar_last_fetch: now
        });
        this.render();
        this.setLoading(false);
        if (btn) btn.disabled = false;
        await this.enrichMonthTimes(calDoc, statusMaps, year, month, reqId);
      }

      if (reqId === this.navRequestId) this.syncSemesterMonthsInBackground(statusMaps);
    } catch (e) {
      console.error('Failed to fetch plato calendar data:', e);
    } finally {
      if (reqId === this.navRequestId) {
        this.setLoading(false);
        if (btn) btn.disabled = false;
      }
    }
  },

  getSemesterMonths(month) {
    if (month >= 3 && month <= 6) {
      return [3, 4, 5, 6]; // 1학기: 3월 ~ 6월
    } else if (month >= 9 && month <= 12) {
      return [9, 10, 11, 12]; // 2학기: 9월 ~ 12월
    } else if (month >= 7 && month <= 8) {
      return [7, 8]; // 여름계절/방학
    } else {
      return [1, 2]; // 겨울계절/방학
    }
  },

  async syncSemesterMonthsInBackground(statusMaps) {
    try {
      const year = this.viewYear;
      const startedRequestId = this.navRequestId;
      const targetMonths = this.getSemesterMonths(this.viewMonth);
      // 현재 열려 있는 월은 이미 fetchAndRefreshData에서 완료되었으므로 제외한 나머지 학기 월들 대상
      const otherMonths = targetMonths.filter(m => m !== this.viewMonth);

      const maps = statusMaps || {
        globalStatusMap: this.cachedStatusMap || {},
        nameStatusMap: this.cachedNameStatusMap || {}
      };

      // 같은 학기의 다른 월들을 병렬로 조회하여 캐시 일괄 동기화
      await Promise.all(otherMonths.map(async (m) => {
        try {
          const cacheKey = `${year}_${m}`;
          const previousTimestamp = this.monthCacheTimestamps?.[cacheKey];
          const calDoc = await this.fetchCalendarDoc(year, m);
          const data = this.parseCalendarDoc(calDoc, year, m, { ...maps, timeMap: this.timeCache });

          if (data && data.activities && this.monthCacheTimestamps?.[cacheKey] === previousTimestamp) {
            data.timeEnriched = false;
            this.monthCache[cacheKey] = data;
            if (!this.monthCacheTimestamps) this.monthCacheTimestamps = {};
            this.monthCacheTimestamps[cacheKey] = Date.now();

            // 백그라운드 동기화 완료 시점에 사용자가 해당 월로 이동해 있다면 즉시 화면 갱신
            if (startedRequestId === this.navRequestId && this.viewYear === year && this.viewMonth === m) {
              this.cachedData = data;
              this.render();
            }
          }
        } catch (err) {
          console.warn(`Plato Calendar: month ${m} background sync failed:`, err);
        }
      }));

      chrome.storage.local.set({
        plato_calendar_months: this.monthCache,
        plato_calendar_month_timestamps: this.monthCacheTimestamps
      });
    } catch (err) {
      console.warn('Plato Calendar: semester months background sync failed:', err);
    }
  },

  async fetchCourseStatuses() {
    let courseLinks = document.querySelectorAll('a[href*="/course/view.php?id="]');
    if (courseLinks.length === 0) {
      if (this.cachedCourses && this.cachedCourses.length > 0) {
        // 이미 저장된 강좌 목록이 있으면 재요청 없이 즉시 사용
        courseLinks = [];
      } else {
        try {
          const cResp = await this.fetchWithTimeout('https://plato.pusan.ac.kr/local/ubion/allcourse/regular/index.php');
          if (cResp.ok) {
            const cText = await cResp.text();
            const cleanCText = this.cleanHtmlForParsing(cText);
            const cDoc = new DOMParser().parseFromString(cleanCText, 'text/html');
            courseLinks = cDoc.querySelectorAll('a[href*="/course/view.php?id="]');
          }
        } catch (e) {
          console.warn('Failed to fetch fallback course list:', e);
        }
      }
    }

    const coursesMap = new Map();
    if (this.cachedCourses && this.cachedCourses.length > 0) {
      this.cachedCourses.forEach(c => coursesMap.set(c.id, c));
    }
    courseLinks.forEach(a => {
      const m = a.href.match(/id=([0-9]+)/);
      if (m) {
        const id = m[1];
        let name = this.cleanCourseName(a.innerText);
        if (name && !coursesMap.has(id)) {
          coursesMap.set(id, { id, name });
        }
      }
    });
    // The regular curriculum DOM does not contain independently enrolled courses.
    // Read the site's actual "My self courses" list, including its course names.
    try {
      const response = await this.fetchWithTimeout('https://plato.pusan.ac.kr/local/ubeclass/my.php');
      if (response.ok && !(response.redirected && /\/login(?:\/|\.php)/.test(response.url))) {
        const doc = new DOMParser().parseFromString(this.cleanHtmlForParsing(await response.text()), 'text/html');
        doc.querySelectorAll('.coursename a[href*="/course/view.php?id="]').forEach(link => {
          const url = new URL(link.getAttribute('href'), 'https://plato.pusan.ac.kr');
          const id = url.searchParams.get('id');
          const name = this.cleanCourseName(link.textContent);
          const period = link.closest('.course-info')?.textContent.match(/\d{4}-\d{2}-\d{2}/g)?.slice(-2);
          const semester = this.getSemesterMonths(this.viewMonth);
          const first = `${this.viewYear}-${String(semester[0]).padStart(2, '0')}-01`;
          const last = `${this.viewYear}-${String(semester.at(-1)).padStart(2, '0')}-31`;
          if (period?.length === 2 && (period[1] < first || period[0] > last)) return;
          if (url.origin === 'https://plato.pusan.ac.kr' && /^\d+$/.test(id || '') && name) {
            coursesMap.set(id, { id, name, source: 'self' });
          }
        });
      }
    } catch (_) {
      // A temporary list failure must not discard already discovered courses.
      console.warn('Plato Calendar: self-course list unavailable');
    }
    const courses = Array.from(coursesMap.values());
    this.cachedCourses = courses;
    const cachedActivities = new Map(Object.values(this.monthCache)
      .flatMap(data => Array.isArray(data?.activities) ? data.activities : [])
      .filter(item => item?.modId).map(item => [item.modId, item]));
    (this.cachedData?.activities || []).forEach(item => { if (item?.modId) cachedActivities.set(item.modId, item); });

    const statusResults = await Promise.all(courses.map(async (c) => {
      const info = { courseId: c.id, courseName: c.name, items: {} };
      try {
        const [actRes, assignRes, courseRes] = await Promise.all([
          this.fetchWithTimeout(`https://plato.pusan.ac.kr/report/ublogs/student/activity.php?id=${c.id}`).catch(() => null),
          this.fetchWithTimeout(`https://plato.pusan.ac.kr/mod/assign/index.php?id=${c.id}`).catch(() => null),
          c.source === 'self' ? this.fetchWithTimeout(`https://plato.pusan.ac.kr/course/view.php?id=${c.id}`).catch(() => null) : null
        ]);

        if (actRes?.ok) {
          const actText = await actRes.text();
          const cleanActText = this.cleanHtmlForParsing(actText);
          const actDoc = new DOMParser().parseFromString(cleanActText, 'text/html');
          actDoc.querySelectorAll('tr[data-modname], tr').forEach(tr => {
            const link = tr.querySelector('td.td-activity a[href*="id="]') ||
                         tr.querySelector('a[href*="/mod/vod/view.php?id="]') ||
                         tr.querySelector('a[href*="/mod/assign/view.php?id="]') ||
                         tr.querySelector('a[href*="/mod/quiz/view.php?id="]') ||
                         tr.querySelector('a[href*="/mod/"]');
            if (link) {
              const m = link.href.match(/id=([0-9]+)/);
              if (m) {
                const modId = m[1];
                const statusTd = tr.querySelector('td.td-status') || tr.querySelector('td:nth-child(4)') || tr.querySelector('td:last-child');
                const statusText = statusTd ? statusTd.innerText.trim() : tr.innerText;
                const isCompleted = this.checkIsCompleted(statusText, tr);
                const completedAt = tr.querySelector('td.td-date')?.innerText.trim() || '';
                const name = tr.querySelector('.name')?.innerText?.trim() || link.innerText.trim();

                let parsedPeriod = '';
                const text = tr.innerText;
                const rangeMatch = text.match(/(\d{1,2})[./월]\s*(\d{1,2})일?\s*~\s*(\d{1,2})[./월]\s*(\d{1,2})일?/);
                if (rangeMatch) {
                  parsedPeriod = `${parseInt(rangeMatch[1])}월 ${parseInt(rangeMatch[2])}일 ~ ${parseInt(rangeMatch[3])}월 ${parseInt(rangeMatch[4])}일`;
                }

                info.items[modId] = {
                  modId,
                  name,
                  href: link.href,
                  courseName: c.name,
                  isCompleted,
                  completedAt,
                  parsedPeriod
                };
              }
            }
          });
        }

        if (assignRes?.ok) {
          const assignText = await assignRes.text();
          const cleanAssignText = this.cleanHtmlForParsing(assignText);
          const assignDoc = new DOMParser().parseFromString(cleanAssignText, 'text/html');
          assignDoc.querySelectorAll('tr').forEach(tr => {
            const link = tr.querySelector('a[href*="/mod/assign/view.php?id="]');
            if (link) {
              const m = link.href.match(/id=([0-9]+)/);
              if (m) {
                const modId = m[1];
                const isCompleted = this.checkIsCompleted(tr.innerText, tr);
                let parsedPeriod = '';
                const text = tr.innerText;
                const tableDue = CalendarTime.parseAll(text).at(-1) || CalendarTime.parse(text);
                const rangeMatch = text.match(/(\d{1,2})[./월]\s*(\d{1,2})일?\s*~\s*(\d{1,2})[./월]\s*(\d{1,2})일?/);
                if (rangeMatch) {
                  parsedPeriod = `${parseInt(rangeMatch[1])}월 ${parseInt(rangeMatch[2])}일 ~ ${parseInt(rangeMatch[3])}월 ${parseInt(rangeMatch[4])}일`;
                } else if (tableDue) {
                  parsedPeriod = `${tableDue.month}월 ${tableDue.day}일`;
                }

                if (!info.items[modId]) {
                  info.items[modId] = {
                    modId,
                    name: link.innerText.trim(),
                    href: link.href,
                    courseName: c.name,
                    isCompleted,
                    parsedPeriod,
                    dueAt: tableDue?.at || null,
                    timePrecision: tableDue?.precision || null,
                    originalDueText: tableDue?.original || ''
                  };
                } else {
                  info.items[modId].isCompleted = isCompleted;
                  if (parsedPeriod && !info.items[modId].parsedPeriod) {
                    info.items[modId].parsedPeriod = parsedPeriod;
                  }
                  if (tableDue) {
                    info.items[modId].dueAt = tableDue.at;
                    info.items[modId].timePrecision = tableDue.precision;
                    info.items[modId].originalDueText = tableDue.original;
                  }
                }
              }
            }
          });
        }
        if (courseRes?.ok) {
          const doc = new DOMParser().parseFromString(this.cleanHtmlForParsing(await courseRes.text()), 'text/html');
          Object.assign(info.items, this.readCourseVodPeriods(doc, c, info.items, cachedActivities));
        }
      } catch (err) {
        console.warn('Plato Calendar: course status fetch error for', c.id, err);
      }
      return info;
    }));

    const globalStatusMap = {};
    const nameStatusMap = {};
    statusResults.forEach(sr => {
      Object.assign(globalStatusMap, sr.items);
      Object.values(sr.items).forEach(item => {
        if (item.name) {
          const cleanName = item.name.replace(/\s+/g, '');
          nameStatusMap[`${sr.courseName}_${cleanName}`] = item;
        }
      });
    });

    this.cachedStatusMap = globalStatusMap;
    this.cachedNameStatusMap = nameStatusMap;
    return { globalStatusMap, nameStatusMap };
  },

  async fetchCalendarDoc(year, month) {
    const timestamp = Math.floor(new Date(year, month - 1, 1, 12, 0, 0).getTime() / 1000);
    const calResp = await this.fetchWithTimeout(`https://plato.pusan.ac.kr/calendar/view.php?view=month&time=${timestamp}`);
    const calText = await calResp.text();

    if (calResp.redirected && calResp.url.includes('/login/')) {
      throw new Error('Session expired: redirected to login');
    }
    if ((calText.includes('id="form-login-sso"') || calText.includes('name="username"')) && calText.includes('name="password"')) {
      throw new Error('Session expired: login form detected');
    }

    const cleanHtml = this.cleanHtmlForParsing(calText);
    return new DOMParser().parseFromString(cleanHtml, 'text/html');
  },

  async fetchMonthCalendar(year, month, forceStatusFetch = false) {
    let statusMaps = {
      globalStatusMap: this.cachedStatusMap || {},
      nameStatusMap: this.cachedNameStatusMap || {}
    };

    if (forceStatusFetch || !this.cachedStatusMap) {
      statusMaps = await this.fetchCourseStatuses();
    }

    const calDoc = await this.fetchCalendarDoc(year, month);
    this.invalidateChangedTimes(statusMaps);
    statusMaps.timeMap = this.timeCache;
    const data = this.parseCalendarDoc(calDoc, year, month, statusMaps);
    data.timeEnriched = false;
    return { data, calDoc, statusMaps };
  },

  async enrichMonthTimes(calDoc, statusMaps, year, month, reqId) {
    try {
      const before = JSON.stringify([this.timeCache, this.feedbackCache]);
      statusMaps.timeMap = await this.fetchPreciseTimes(calDoc, statusMaps, year, month);
      if (reqId !== this.navRequestId || year !== this.viewYear || month !== this.viewMonth) return;
      if (before === JSON.stringify([this.timeCache, this.feedbackCache])) {
        // The first render already used every cached precise time.
        this.cachedData.timeEnriched = !this.cachedData.hasUnresolvedDeadlines;
        chrome.storage.local.set({ plato_calendar_data: this.cachedData,
          plato_calendar_months: this.monthCache });
        return;
      }
      const data = this.parseCalendarDoc(calDoc, year, month, statusMaps);
      data.timeEnriched = !data.hasUnresolvedDeadlines;
      this.cachedData = data;
      const key = `${year}_${month}`;
      this.monthCache[key] = data;
      chrome.storage.local.set({ plato_calendar_data: data, plato_calendar_months: this.monthCache });
      this.render();
    } catch (error) {
      console.warn('Plato Calendar: precise time enrichment failed:', error);
    }
  },

  invalidateChangedTimes(statusMaps) {
    Object.entries(statusMaps.globalStatusMap || {}).forEach(([id, item]) => {
      const cached = this.timeCache[id];
      if (!cached?.dueAt || !item.dueAt) return;
      const day = value => new Date(value).toLocaleDateString('en-CA', { timeZone: 'Asia/Seoul' });
      const unit = item.timePrecision === 'minute' ? 60000 : 1000;
      if (day(cached.dueAt) !== day(item.dueAt) ||
          (['minute', 'second'].includes(item.timePrecision) &&
           Math.floor(Date.parse(cached.dueAt) / unit) !==
           Math.floor(Date.parse(item.dueAt) / unit))) delete this.timeCache[id];
    });
  },

  readFeedbackDetail(doc, id) {
    // The activity report can omit surveys entirely. Only the actual feedback
    // view and its official completion alert establish personal completion;
    // "진행중" describes the survey period, not the user's response state.
    const link = doc.querySelector('#page-mod-header .mod-info[href*="/mod/feedback/view.php"]');
    if (!link) return null;
    try {
      const url = new URL(link.getAttribute('href'), 'https://plato.pusan.ac.kr');
      if (url.origin !== 'https://plato.pusan.ac.kr' || url.pathname !== '/mod/feedback/view.php' ||
          url.searchParams.get('id') !== id) return null;
    } catch (_) { return null; }
    const result = {};
    const alerts = [...doc.querySelectorAll('#region-main .alert, #region-main [role="alert"]')];
    if (alerts.some(node => /^이미 활동을 완료했습니다\.?$/.test(node.textContent.replace(/\s+/g, ' ').trim()))) {
      result.isCompleted = true;
    }
    const course = doc.querySelector('#pw-header .breadcrumb a[href*="/course/view.php"]');
    if (course) {
      try {
        const url = new URL(course.getAttribute('href'), 'https://plato.pusan.ac.kr');
        const courseId = url.searchParams.get('id');
        if (url.origin === 'https://plato.pusan.ac.kr' && /^\d+$/.test(courseId || '')) {
          result.courseId = courseId;
          result.courseName = this.cachedCourses?.find(item => item.id === courseId)?.name || this.cleanCourseName(course.textContent);
        }
      } catch (_) { /* Leave course metadata unchanged if the breadcrumb is invalid. */ }
    }
    return result;
  },

  readCourseVodPeriods(doc, course, knownItems = {}, cachedActivities = new Map(), deadlineDays = new Map()) {
    const items = {};
    doc.querySelectorAll('.grid-row').forEach(row => {
      const link = row.querySelector('.cell-activity a[href*="/mod/vod/view.php"]');
      if (!link) return;
      const url = new URL(link.getAttribute('href'), 'https://plato.pusan.ac.kr');
      const id = url.searchParams.get('id');
      if (url.origin !== 'https://plato.pusan.ac.kr' || !/^\d+$/.test(id || '')) return;
      const points = CalendarTime.parseAll(row.querySelector('.cell-period')?.textContent || '');
      if (!points.length) return;
      const due = points.at(-1);
      const sourceDate = due.original.match(/(\d{4})\D+(\d{1,2})\D+(\d{1,2})/);
      // A single timestamp is an end only when the official calendar explicitly
      // identifies the same activity and date as due. Never reinterpret a start.
      if (points.length === 1 && (!sourceDate ||
          !deadlineDays.get(id)?.has(sourceDate.slice(1).map(Number).join('-')))) return;
      const start = points.length > 1 ? points[0] : null;
      items[id] = { ...knownItems[id], modId: id, courseId: course.id,
        name: link.textContent.trim(), href: url.href, courseName: course.name, type: '강의',
        isCompleted: knownItems[id]?.isCompleted ?? cachedActivities.get(id)?.isCompleted ?? this.checkIsCompleted(row.querySelector('.cell-activity-status')?.textContent),
        parsedPeriod: start ? `${start.month}월 ${start.day}일 ~ ${due.month}월 ${due.day}일` : `${due.month}월 ${due.day}일`,
        startAt: start?.at || null, startTimePrecision: start?.precision || null,
        dueAt: due.at, timePrecision: due.precision, originalDueText: due.original,
        dueYear: due.year, dueMonth: due.month, dueDay: due.day };
    });
    return items;
  },

  async enrichRegularCourseVodTimes(refs, statusMaps, calDoc, year, month) {
    const requestId = this.navRequestId;
    const known = statusMaps.globalStatusMap || {};
    const deadlineDays = new Map();
    calDoc.querySelectorAll('td.day li[data-event-eventtype]').forEach(li => {
      if (!['due', 'close'].includes(li.getAttribute('data-event-eventtype'))) return;
      const link = li.querySelector('a[href*="/mod/vod/view.php"]');
      if (!link) return;
      const url = new URL(link.getAttribute('href'), 'https://plato.pusan.ac.kr');
      const id = url.searchParams.get('id');
      const cell = li.closest('td.day');
      const day = Number(cell?.getAttribute('data-day') || cell?.querySelector('.day-number')?.textContent);
      if (url.origin !== 'https://plato.pusan.ac.kr' || !/^\d+$/.test(id || '') ||
          !Number.isInteger(day) || day < 1 || day > new Date(year, month, 0).getDate() ||
          cell.classList.contains('othermonth') || cell.classList.contains('noday')) return;
      if (!deadlineDays.has(id)) deadlineDays.set(id, new Set());
      deadlineDays.get(id).add(`${year}-${month}-${day}`);
    });
    const courses = (this.cachedCourses || []).filter(course => course.source !== 'self' &&
      [...refs].some(([id, href]) => /\/mod\/vod\//.test(href) &&
        (known[id]?.courseId === course.id || known[id]?.courseName === course.name)));
    let cursor = 0;
    const worker = async () => {
      while (cursor < courses.length) {
        const course = courses[cursor++];
        const key = `course:${course.id}:${requestId}`;
        let request = this.timeRequests.get(key);
        if (!request) {
          request = (async () => {
            try {
              const response = await this.fetchWithTimeout(`https://plato.pusan.ac.kr/course/view.php?id=${course.id}`, {}, 6000);
              if (!response.ok || (response.redirected && /\/login(?:\/|\.php)/.test(response.url))) return null;
              return new DOMParser().parseFromString(this.cleanHtmlForParsing(await response.text()), 'text/html');
            } catch (_) { return null; }
          })();
          this.timeRequests.set(key, request);
        }
        try {
          const doc = await request;
          if (requestId !== this.navRequestId) continue;
          const items = doc ? this.readCourseVodPeriods(doc, course, known, new Map(), deadlineDays) : {};
          Object.entries(items).forEach(([id, item]) => {
            if (!refs.has(id)) return;
            this.timeCache[id] = { startAt: item.startAt, startTimePrecision: item.startTimePrecision,
              dueAt: item.dueAt, timePrecision: item.timePrecision, originalDueText: item.originalDueText,
              dueYear: item.dueYear, dueMonth: item.dueMonth, dueDay: item.dueDay, fetchedAt: Date.now() };
          });
        } finally {
          if (this.timeRequests.get(key) === request) this.timeRequests.delete(key);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, courses.length) }, worker));
  },

  async fetchPreciseTimes(calDoc, statusMaps, year, month) {
    const links = [...calDoc.querySelectorAll('li[data-region="event-item"] a[href*="/mod/"]')]
      .map(link => link.href).sort();
    const deadlines = Object.entries(statusMaps.globalStatusMap || {})
      .map(([id, item]) => [id, item.dueAt || '']).sort(([a], [b]) => a.localeCompare(b));
    const key = `${year}_${month}_${JSON.stringify([links, deadlines])}`;
    if (this.preciseRuns.has(key)) return this.preciseRuns.get(key);
    const run = this.fetchPreciseTimesImpl(calDoc, statusMaps, year, month);
    this.preciseRuns.set(key, run);
    try { return await run; } finally { this.preciseRuns.delete(key); }
  },

  async fetchPreciseTimesImpl(calDoc, statusMaps, year, month) {
    const refs = new Map();
    calDoc.querySelectorAll('li[data-region="event-item"] a[href*="/mod/"]').forEach(link => {
      const match = link.href.match(/\/mod\/(assign|vod|quiz|feedback)\/view\.php\?id=(\d+)/);
      if (match) refs.set(match[2], link.href);
    });
    Object.values(statusMaps.globalStatusMap || {}).forEach(item => {
      const due = [...(item.parsedPeriod || '').matchAll(/(\d{1,2})월\s*(\d{1,2})일/g)].pop();
      const previousMonth = month === 1 ? 12 : month - 1;
      const dueMonth = item.dueAt ? CalendarTime.seoulParts(item.dueAt).month : Number(due?.[1]);
      if ([month, previousMonth].includes(dueMonth) && item.href) refs.set(item.modId, item.href);
    });
    // Bulk periods run after the first render, before redundant VOD detail requests.
    if (this.cachedCourses?.some(course => course.source !== 'self') &&
        [...refs.values()].some(href => /\/mod\/vod\//.test(href))) {
      await this.enrichRegularCourseVodTimes(refs, statusMaps, calDoc, year, month);
    }
    const entries = [...refs].filter(([id, href]) => {
      try {
        const url = new URL(href, location.origin);
        return url.origin === 'https://plato.pusan.ac.kr' && /\/mod\/(assign|vod|quiz|feedback)\/view\.php$/.test(url.pathname) && url.searchParams.get('id') === id;
      } catch (error) { return false; }
    });
    let cursor = 0;
    const worker = async () => {
      while (cursor < entries.length) {
        const [id, href] = entries[cursor++];
        const isFeedback = new URL(href).pathname === '/mod/feedback/view.php';
        const listedDue = statusMaps.globalStatusMap?.[id]?.dueAt;
        const fresh = () => {
          if (isFeedback) return false; // Personal completion must refresh even with a fresh time cache.
          const cached = this.timeCache[id];
          const sameDay = !listedDue || !cached?.dueAt ||
            new Date(listedDue).toLocaleDateString('en-CA', { timeZone: 'Asia/Seoul' }) ===
            new Date(cached.dueAt).toLocaleDateString('en-CA', { timeZone: 'Asia/Seoul' });
          return cached && sameDay && Date.now() - cached.fetchedAt < 60000;
        };
        if (fresh()) continue;
        if (this.timeRequests.has(id)) {
          await this.timeRequests.get(id);
          if (statusMaps.globalStatusMap?.[id]) this.invalidateChangedTimes({
            globalStatusMap: { [id]: statusMaps.globalStatusMap[id] }
          });
          if (fresh() || (isFeedback && this.feedbackCache[id])) continue;
        }
        const request = (async () => {
        try {
          const response = await this.fetchWithTimeout(href, {}, 6000);
          if (!response.ok || (response.redirected && /\/login\//.test(response.url))) return;
          const html = await response.text();
          if (/id="form-login-sso"/.test(html)) return;
          const doc = new DOMParser().parseFromString(this.cleanHtmlForParsing(html), 'text/html');
          if (isFeedback) {
            const details = this.readFeedbackDetail(doc, id);
            if (!details) return; // Login, access-denied or another activity page.
            this.feedbackCache[id] = { ...this.feedbackCache[id], ...details };
          }
          const rows = [...doc.querySelectorAll('li.cml-item')];
          const assignmentDue = rows.find(row => /종료\s*일시/.test(row.querySelector('.cml-label')?.textContent || ''))
            ?.querySelector('.cml-text')?.textContent || '';
          const start = isFeedback ? null : CalendarTime.parse(doc.querySelector('.timeopen')?.textContent || '');
          const due = CalendarTime.parse(doc.querySelector('.timeclose')?.textContent || assignmentDue);
          if (due) this.timeCache[id] = {
            startAt: start?.at || null, startTimePrecision: start?.precision || null,
            dueAt: due.at, timePrecision: due.precision, originalDueText: due.original,
            dueYear: due.year, dueMonth: due.month, dueDay: due.day,
            fetchedAt: Date.now()
          };
        } catch (error) {
          console.warn('Plato Calendar: deadline detail unavailable for', id);
        }
        })();
        this.timeRequests.set(id, request);
        try { await request; } finally {
          if (this.timeRequests.get(id) === request) this.timeRequests.delete(id);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, entries.length) }, worker));
    return this.timeCache;
  },

  reconcileDeadlineData(data) {
    const { curYear, curMonth } = data;
    const lastDay = new Date(curYear, curMonth, 0).getDate();
    data.activities = (data.activities || []).filter(item => {
      if (!item) return false;
      const dates = [...String(item.parsedPeriod || '').matchAll(/(\d{1,2})월\s*(\d{1,2})일/g)];
      if (!item.dueAt && dates.length) {
        const end = dates.at(-1);
        item.dueMonth = Number(end[1]);
        item.dueDay = Number(end[2]);
        const crossesYear = dates.length > 1 && Number(dates[0][1]) > item.dueMonth;
        if (!Number.isInteger(item.dueYear)) {
          item.dueYear = curYear + (crossesYear && curMonth >= Number(dates[0][1]) ? 1 : 0);
        }
      }
      if (item.dueAt && typeof CalendarTime !== 'undefined') {
        const due = CalendarTime.seoulParts(item.dueAt);
        item.dueYear = due.year; item.dueMonth = due.month; item.dueDay = due.day;
      }
      if ((item.dueYear && item.dueYear !== curYear) || (item.dueMonth && item.dueMonth !== curMonth)) return false;
      // A duration visible through the month's last cell may continue into
      // another month. Do not invent a deadline from that clipped interval,
      // including when repairing a previous version's persisted cache.
      const vod = item.type === '강의' || /\/mod\/vod\//.test(item.href || '');
      if (vod && !item.dueAt && !dates.length && !item.dueMonth &&
          item.dueDay === lastDay && item.startDay < item.dueDay) {
        data.hasUnresolvedDeadlines = true;
        return false;
      }
      return true;
    });
    data.dayDueActivitiesMap = {};
    data.activities.forEach(item => {
      if (item.dueDay) (data.dayDueActivitiesMap[item.dueDay] ||= []).push(item);
    });
    (data.days || []).forEach(day => { if (day) day.events = data.dayDueActivitiesMap[day.day] || []; });
    return data;
  },

  parseCalendarDoc(calDoc, curYear, curMonth, statusMaps) {
    const globalStatusMap = statusMaps?.globalStatusMap || this.cachedStatusMap || {};
    const nameStatusMap = statusMaps?.nameStatusMap || this.cachedNameStatusMap || {};
    const timeMap = statusMaps?.timeMap || this.timeCache;
    const previous = new Map((this.monthCache[`${curYear}_${curMonth}`]?.activities || [])
      .filter(item => item?.modId).map(item => [item.modId, item]));
    const totalDays = new Date(curYear, curMonth, 0).getDate();
    const dayCells = calDoc.querySelectorAll('td.day');

    const rawEvents = [];
    const days = [];
    const now = new Date();

    if (dayCells.length > 0) {
      dayCells.forEach(td => {
        if (td.classList.contains('othermonth') || td.classList.contains('noday')) return;
        const dayNum = td.querySelector('.day-number')?.innerText?.trim() || td.getAttribute('data-day');
        const day = dayNum ? parseInt(dayNum, 10) : null;
        if (!day || day < 1 || day > totalDays) return;

        const isToday = (curYear === now.getFullYear() && curMonth === (now.getMonth() + 1) && day === now.getDate());
        const dObj = new Date(curYear, curMonth - 1, day);
        const isWeekend = (dObj.getDay() === 0 || dObj.getDay() === 6);

        const dayEvents = [];
        td.querySelectorAll('li[data-region="event-item"]').forEach(li => {
          const comp = li.getAttribute('data-event-component') || '';
          const eventId = li.getAttribute('data-event-id') || li.querySelector('a[data-event-id]')?.getAttribute('data-event-id') || '';
          const a = li.querySelector('a[href*="/mod/"]') || li.querySelector('a');
          const href = a ? a.href : '';
          let title = a ? (a.getAttribute('title') || a.innerText) : '';
          title = title.replace(/&nbsp;/g, ' ').replace(/기한$/, '').trim();

          const modIdMatch = href.match(/id=([0-9]+)/);
          let modId = modIdMatch ? modIdMatch[1] : '';
          if (href.includes('/calendar/view.php')) {
            modId = '';
          }

          const courseLink = li.closest('td')?.querySelector('.course-name, a[href*="/course/view.php"]') ||
                             li.querySelector('a[href*="/course/view.php"]');
          let inferredCourseName = courseLink ? this.cleanCourseName(courseLink.innerText) : '';

          let statusInfo = modId ? globalStatusMap[modId] : null;
          if (!statusInfo && title) {
            const cleanT = title.replace(/\s+/g, '');
            if (inferredCourseName && nameStatusMap[`${inferredCourseName}_${cleanT}`]) {
              statusInfo = nameStatusMap[`${inferredCourseName}_${cleanT}`];
            } else {
              const matchedKey = Object.keys(nameStatusMap).find(k => k.endsWith(`_${cleanT}`));
              if (matchedKey) statusInfo = nameStatusMap[matchedKey];
            }
          }

          if (!statusInfo && modId) statusInfo = previous.get(modId);
          if (modId && this.feedbackCache[modId]) statusInfo = { ...statusInfo, ...this.feedbackCache[modId] };
          const isCompleted = !!statusInfo?.isCompleted;
          const courseName = statusInfo?.courseName || inferredCourseName || '교과과정';
          const parsedPeriod = statusInfo?.parsedPeriod || '';
          const cached = previous.get(modId);
          const cachedTime = !statusInfo?.dueAt && !statusInfo?.parsedPeriod && cached?.dueAt ? {
            startAt: cached.startAt, startTimePrecision: cached.startTimePrecision,
            dueAt: cached.dueAt, timePrecision: cached.timePrecision, originalDueText: cached.originalDueText
          } : null;
          const precise = modId ? (timeMap[modId] || (statusInfo?.dueAt ? statusInfo : cachedTime)) : null;

          const ev = {
            day,
            eventId,
            modId,
            comp,
            type: comp === 'mod_assign' ? '과제' : comp === 'mod_vod' ? '강의' : comp === 'mod_quiz' ? '퀴즈' : '활동',
            title,
            href,
            isCompleted,
            courseName,
            parsedPeriod,
            ...(precise || {})
          };

          dayEvents.push(ev);
          rawEvents.push(ev);
        });

        days.push({
          day,
          isToday,
          isWeekend,
          events: dayEvents
        });
      });
    }

    if (days.length === 0) {
      for (let day = 1; day <= totalDays; day++) {
        const isToday = (curYear === now.getFullYear() && curMonth === (now.getMonth() + 1) && day === now.getDate());
        const dObj = new Date(curYear, curMonth - 1, day);
        const isWeekend = (dObj.getDay() === 0 || dObj.getDay() === 6);
        days.push({ day, isToday, isWeekend, events: [] });
      }
    }

    // 일자 순 정렬 (1일부터 오름차순)
    days.sort((a, b) => a.day - b.day);

    // 활동별 시작일 및 마감일(기간) 산출 및 유니크 활동 목록 구성
    const uniqueMap = new Map();
    rawEvents.forEach(ev => {
      const key = ev.modId 
        ? `${ev.courseName}_mod_${ev.modId}` 
        : `${ev.courseName}_title_${ev.title}_${ev.day}`;

      if (!uniqueMap.has(key)) {
        uniqueMap.set(key, {
          ...ev,
          startDay: ev.day,
          dueDay: ev.day
        });
      } else {
        const existing = uniqueMap.get(key);
        if (ev.day < existing.startDay) {
          existing.startDay = ev.day;
        }
        if (ev.day > existing.dueDay) {
          existing.dueDay = ev.day;
        }
        if (ev.isCompleted !== undefined && !ev.isCompleted) {
          existing.isCompleted = false;
        }
        if (ev.parsedPeriod && !existing.parsedPeriod) {
          existing.parsedPeriod = ev.parsedPeriod;
        }
      }
    });

    // 강좌 활동 현황 중 해당 월에 마감인 항목이 캘린더 HTML에서 누락된 경우 보정
    if (globalStatusMap) {
      Object.values(globalStatusMap).forEach(item => {
        const precise = timeMap[item.modId] || (item.dueAt ? item : null);
        if (!item.parsedPeriod && !precise?.dueAt) return;
        const matches = [...(item.parsedPeriod || '').matchAll(/(\d{1,2})월\s*(\d{1,2})일/g)];
        if (matches.length === 0 && !precise?.dueAt) return;
        const lastMatch = matches[matches.length - 1];
        const preciseDue = precise?.dueAt ? CalendarTime.seoulParts(precise.dueAt) : null;
        const dueM = preciseDue?.month || parseInt(lastMatch[1], 10);
        const dueD = preciseDue?.day || parseInt(lastMatch[2], 10);

        if ((!preciseDue || preciseDue.year === curYear) && dueM === curMonth && dueD >= 1 && dueD <= totalDays) {
          const key = `${item.courseName}_mod_${item.modId}`;
          if (!uniqueMap.has(key)) {
            const firstMatch = matches[0];
            const startD = firstMatch && parseInt(firstMatch[1], 10) === curMonth ? parseInt(firstMatch[2], 10) : dueD;
            const newAct = {
              day: dueD,
              startDay: startD,
              dueDay: dueD,
              eventId: '',
              modId: item.modId,
              comp: 'mod_activity',
              type: item.type || (/\/mod\/vod\//.test(item.href || '') ? '강의' : item.name.includes('과제') ? '과제' : item.name.includes('퀴즈') ? '퀴즈' : '활동'),
              title: item.name,
              href: item.href || '',
              isCompleted: item.isCompleted,
              courseName: item.courseName,
              parsedPeriod: item.parsedPeriod,
              ...(precise || {})
            };
            uniqueMap.set(key, newAct);
          } else {
            const existing = uniqueMap.get(key);
            existing.dueDay = dueD;
            existing.day = dueD;
            if (matches.length >= 2) {
              const startD = (parseInt(matches[0][1], 10) === curMonth) ? parseInt(matches[0][2], 10) : dueD;
              existing.startDay = startD;
            }
          }
        }
      });
    }

    // A 24:00 deadline belongs to the following date/month.
    const reconciled = this.reconcileDeadlineData({ curYear, curMonth, activities: Array.from(uniqueMap.values()) });
    const uniqueActivities = reconciled.activities;
    uniqueActivities.forEach(item => CalendarTime.applyStatus(item, curYear, curMonth));

    const dayDueActivitiesMap = {};
    uniqueActivities.forEach(act => {
      if (!dayDueActivitiesMap[act.dueDay]) {
        dayDueActivitiesMap[act.dueDay] = [];
      }
      dayDueActivitiesMap[act.dueDay].push(act);
    });

    // 빨간색 미완료(pending) 일정을 최우선으로, 그 다음 기한 지남(passed), 완료(done) 순으로 정렬
    Object.keys(dayDueActivitiesMap).forEach(day => {
      dayDueActivitiesMap[day].sort(CalendarTime.compare);
    });

    // 각 일자별 이벤트 목록을 마감일 기준 활동 목록으로 정확히 동기화
    days.forEach(dObj => {
      dObj.events = dayDueActivitiesMap[dObj.day] || [];
    });

    uniqueActivities.sort(CalendarTime.compare);

    return {
      curYear,
      curMonth,
      days,
      activities: uniqueActivities,
      hasUnresolvedDeadlines: !!reconciled.hasUnresolvedDeadlines,
      dayDueActivitiesMap
    };
  },

  render() {
    if (!this.cachedData) return;
    ensureMonthGridData(this.cachedData, this.viewYear, this.viewMonth);
    this.reconcileDeadlineData(this.cachedData);
    if (typeof CalendarTime !== 'undefined') CalendarTime.refreshData(this.cachedData);
    const { curYear, curMonth, days } = this.cachedData;

    const yearEl = document.querySelector('#plato-cal-year-text');
    if (yearEl) yearEl.innerText = `${curYear}년`;

    const monthEl = document.querySelector('#plato-cal-month-text');
    if (monthEl) monthEl.innerText = `${curMonth}월`;

    this.renderLargeDaysGrid(days, curYear, curMonth);
    this.renderDetailPanel();
    this.finishViewportRestore?.();
    this.finishViewportRestore = null;
  },

  renderLargeDaysGrid(days, curYear, curMonth) {
    const grid = document.querySelector('#plato-large-days-grid');
    if (!grid) return;
    grid.innerHTML = '';

    const dayDueMap = this.cachedData?.dayDueActivitiesMap || {};

    // 1일 요일 맞춤 빈 셀
    const firstDay = days[0];
    if (firstDay && firstDay.day === 1) {
      const d = new Date(curYear, curMonth - 1, 1);
      const startDayOfWeek = d.getDay();
      for (let i = 0; i < startDayOfWeek; i++) {
        const empty = document.createElement('div');
        empty.className = 'plato-large-day-cell empty';
        grid.appendChild(empty);
      }
    }

    const now = new Date();

    days.forEach((d) => {
      const cell = document.createElement('div');
      cell.className = 'plato-large-day-cell';
      
      const isToday = (curYear === now.getFullYear() && curMonth === (now.getMonth() + 1) && d.day === now.getDate());
      if (isToday) cell.classList.add('today');
      if (this.selectedDay === d.day) cell.classList.add('selected');

      const todayMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
      const cellMidnight = new Date(curYear, curMonth - 1, d.day).getTime();
      const isPast = cellMidnight < todayMidnight;
      if (isPast) cell.classList.add('is-past');

      const dayOfWeek = new Date(curYear, curMonth - 1, d.day).getDay();
      if (dayOfWeek === 0) cell.classList.add('weekend-sun');
      if (dayOfWeek === 6) cell.classList.add('weekend-sat');

      const rawDueActs = dayDueMap[d.day] || [];
      // 빨간색 미완료(pending) 일정을 최우선으로, 그 다음 기한 지남(passed), 완료(done) 순으로 정렬
      const dueActs = rawDueActs.slice().sort((a, b) => {
        const rank = { pending: 1, passed: 2, done: 3 };
        const rA = rank[a.statusType] || 99;
        const rB = rank[b.statusType] || 99;
        if (rA !== rB) return rA - rB;
        const typeRank = { '과제': 1, '퀴즈': 2, '강의': 3, '활동': 4 };
        const tA = typeRank[a.type] || 5;
        const tB = typeRank[b.type] || 5;
        if (tA !== tB) return tA - tB;
        return (a.title || '').localeCompare(b.title || '');
      });

      const pendingCount = dueActs.filter(a => a.statusType === 'pending').length;
      const doneCount = dueActs.filter(a => a.statusType === 'done').length;
      const passedCount = dueActs.filter(a => a.statusType === 'passed').length;

      // 상태별 셀 하이라이트 (지난 날짜는 무조건 회색 처리하므로 액센트 바 제외)
      if (!isPast) {
        if (pendingCount > 0) {
          cell.classList.add('has-pending');
        } else if (doneCount > 0 && passedCount === 0) {
          cell.classList.add('all-done');
        }
      }

      // 상단 행: 일자 숫자 + 직관적인 큰 색상 뱃지 (지난 날짜는 무조건 회색 뱃지)
      let countBadgeHtml = '';
      if (isPast) {
        if (dueActs.length > 0) {
          countBadgeHtml = `<span class="plato-day-badge badge-passed">${dueActs.length}</span>`;
        }
      } else {
        if (pendingCount > 0) {
          countBadgeHtml = `<span class="plato-day-badge badge-pending">${pendingCount}</span>`;
        } else if (doneCount > 0) {
          countBadgeHtml = `<span class="plato-day-badge badge-done"><svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round" style="display:inline-block;vertical-align:middle;"><polyline points="20 6 9 17 4 12"></polyline></svg></span>`;
        } else if (passedCount > 0) {
          countBadgeHtml = `<span class="plato-day-badge badge-passed">${passedCount}</span>`;
        }
      }

      // 셀 내부 칩들 (미완료 빨간색 일정 우선 노출)
      let chipsHtml = '';
      if (dueActs.length > 0) {
        // 미완료(pending) 일정이 우선적으로 다 노출되도록 표시 개수 동적 결정:
        // - 전체 일정이 3개 이하이면 3개 모두 표시 (+1 뱃지 대신 실제 일정 노출)
        // - 미완료 일정이 3개 이상이면 미완료 일정을 3개까지 우선 노출
        // - 그 외 기본 2개 노출 + 남은 개수 뱃지(+N)
        let maxDisplay = 2;
        if (dueActs.length <= 3) {
          maxDisplay = dueActs.length;
        } else if (pendingCount >= 3) {
          maxDisplay = 3;
        } else {
          maxDisplay = 2;
        }

        const visibleActs = dueActs.slice(0, maxDisplay);
        const remainCount = dueActs.length - maxDisplay;

        const chipsList = visibleActs.map(act => {
          const chipClass = isPast ? 'chip-passed' : `chip-${act.statusType}`;
          return `
            <span class="plato-event-chip ${chipClass}" title="[${act.courseName}] ${act.title}">
              ${act.title}
            </span>
          `;
        }).join('');

        const moreBadge = remainCount > 0 ? `<div class="plato-more-chips-badge">+${remainCount}</div>` : '';
        chipsHtml = `<div class="plato-day-events-container">${chipsList}${moreBadge}</div>`;
      } else {
        chipsHtml = `<div class="plato-day-events-container"></div>`;
      }

      const dayTooltip = isToday ? `오늘 (${d.day}일)` : `${d.day}일`;
      cell.innerHTML = `
        <div class="plato-day-top-row">
          <span class="plato-day-num" title="${dayTooltip}">${d.day}</span>
          ${countBadgeHtml}
        </div>
        ${chipsHtml}
      `;

      cell.addEventListener('click', () => {
        if (this.selectedDay === d.day) {
          this.selectedDay = null;
          cell.classList.remove('selected');
        } else {
          document.querySelectorAll('.plato-large-day-cell.selected').forEach(c => c.classList.remove('selected'));
          this.selectedDay = d.day;
          cell.classList.add('selected');
        }
        this.renderDetailPanel();

        const detailPanel = document.querySelector('#plato-calendar-detail-panel');
        if (detailPanel && this.selectedDay !== null) {
          detailPanel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
      });

      grid.appendChild(cell);
    });
  },

  renderDetailPanel() {
    const panel = document.querySelector('#plato-calendar-detail-panel');
    const grid = document.querySelector('#plato-detail-cards-grid');
    const titleText = document.querySelector('#plato-detail-title-text');
    const closeBtn = document.querySelector('#plato-detail-close-btn');
    if (!panel || !grid) return;

    // 디폴트 상태: 아무 날짜도 클릭되지 않은 경우 상세 패널 숨김 (전체보기 제거)
    if (this.selectedDay === null) {
      panel.style.display = 'none';
      grid.innerHTML = '';
      return;
    }

    // 특정 날짜를 클릭했을 때만 패널 노출
    panel.style.display = 'block';

    if (!this.cachedData) return;

    const rawItems = (this.cachedData.activities || []).filter(a => a.dueDay === this.selectedDay);
    const items = rawItems.slice().sort(compareCachedActivity);
    const curYear = this.cachedData.curYear;
    const curMonth = this.cachedData.curMonth;
    const d = new Date(curYear, curMonth - 1, this.selectedDay);
    const dayName = this.WEEKDAYS_KO[d.getDay()] || '';

    if (titleText) {
      titleText.innerText = `${curMonth}월 ${this.selectedDay}일(${dayName}) 마감 일정 (${items.length})`;
    }
    if (closeBtn) {
      closeBtn.innerText = '닫기';
      closeBtn.style.display = 'inline-block';
    }

    if (items.length === 0) {
      grid.innerHTML = `
        <div class="plato-tasks-empty">
          <span>${this.selectedDay}일에 예정된 마감 일정이 없습니다.</span>
        </div>
      `;
      return;
    }

    // 카드 렌더링: 두꺼운 상태 바(좌측 6px), 큰 상태 뱃지, 기간(몇월몇일 ~ 몇월몇일)
    grid.innerHTML = items.map(item => {
      const cardClass = `card-${item.statusType}`;
      const badgeClass = `badge-${item.statusType}`;
      return `
        <a href="${item.href}" class="plato-task-card ${cardClass}" target="_blank" rel="noopener noreferrer">
          <div class="plato-task-card-header">
            <span class="plato-task-course">[${item.type}] ${item.courseName}</span>
            <span class="plato-task-status-badge ${badgeClass}">${item.statusLabel}</span>
          </div>
          <span class="plato-task-name" title="${item.title}">${item.title}</span>
          <div class="plato-task-meta">
            <span class="plato-task-period">${item.periodText}</span>
            ${!item.isCompleted && item.dDayText ? `<span class="plato-task-dday dday-${item.statusType}">${item.dDayText}</span>` : ''}
          </div>
        </a>
      `;
    }).join('');
  }
};

/* ==========================================================================
   BBITS (부산공유대학) SMART CALENDAR & DASHBOARD ENGINE
   ========================================================================== */
const BbitsCalendar = {
  selectedDay: null,
  cachedData: null,
  viewYear: new Date().getFullYear(),
  viewMonth: new Date().getMonth() + 1,
  monthCache: {},
  monthCacheTimestamps: {},
  cachedStatusMap: null,
  cachedNameStatusMap: null,
  cachedCourses: null,
  navRequestId: 0,

  WEEKDAYS_KO: ['일', '월', '화', '수', '목', '금', '토'],

  cleanCourseName(rawName) {
    if (!rawName) return '공유대학 강좌';
    let clean = rawName;
    clean = clean.replace(/\[?교과\]?\s*[-–:]?\s*/gi, '');
    clean = clean.replace(/\[?\d{4}[-~_]\d{1,2}학기\]?\s*[-–:]?\s*/g, '');
    clean = clean.replace(/\d{4}년\s*\d{1,2}학기\s*/g, '');
    clean = clean.replace(/\[(교과|학부|전공|교양)\]\s*[-–:]?\s*/gi, '');
    clean = clean.replace(/^[0-9]+년\s+[0-9]+학기\s+교과과정\s+학부\s*/, '');
    clean = clean.replace(/\bNEW\b/g, '');
    clean = clean.replace(/([가-힣]{1,2})\s+\1([가-힣]+)/g, '$1$2');
    return clean.replace(/\s+/g, ' ').trim();
  },

  getWeekdayStr(year, month, day) {
    if (!day) return '';
    const d = new Date(year, month - 1, day);
    return this.WEEKDAYS_KO[d.getDay()] || '';
  },

  formatPeriodText(parsedPeriod, year, month, startDay, dueDay) {
    if (parsedPeriod) {
      return parsedPeriod.replace(/(\d{1,2})월\s*(\d{1,2})일/g, (match, m, d) => {
        const mNum = parseInt(m, 10);
        const dNum = parseInt(d, 10);
        const w = this.getWeekdayStr(year, mNum, dNum);
        return `${mNum}월 ${dNum}일(${w})`;
      });
    }

    if (startDay && startDay !== dueDay) {
      const startW = this.getWeekdayStr(year, month, startDay);
      const dueW = this.getWeekdayStr(year, month, dueDay);
      return `${month}월 ${startDay}일(${startW}) ~ ${month}월 ${dueDay}일(${dueW})`;
    } else {
      const dueW = this.getWeekdayStr(year, month, dueDay);
      return `${month}월 ${dueDay}일(${dueW}) 마감`;
    }
  },

  checkIsCompleted(statusText, trElement) {
    const text = (statusText || trElement?.innerText || '').trim();
    if (!text) return false;

    // 1. 명백한 미완료/부정 키워드 우선 체크
    if (/미완료|미제출|미학습|미응시|미수강|결석|진행중|학습전|학습\s*전|미달|부족/.test(text)) {
      return false;
    }

    // 2. 결석/X 표시 체크
    if (/\bX\b|[\u2715\u2716\u274C]/.test(text) && !/[O\u2B55]/.test(text)) {
      return false;
    }

    // 3. 진도율 체크 (100% 미만이면 미완료)
    const percentMatch = text.match(/(\d{1,3})\s*%/);
    if (percentMatch) {
      const pct = parseInt(percentMatch[1], 10);
      if (pct < 100) return false;
      if (pct >= 100) return true;
    }

    // 4. 완료/출석/제출 긍정 키워드 체크
    if (/제출\s*완료|학습\s*완료|응시\s*완료|출석|출석인정/.test(text)) {
      return true;
    }
    if (/(?:^|[^미])완료/.test(text)) {
      return true;
    }
    if (/\bO\b|[O⭕]/.test(text)) {
      return true;
    }

    // 5. DOM 클래스 체크
    if (trElement) {
      if (trElement.querySelector('.text-danger, .label-danger, .badge-danger, .danger')) {
        return false;
      }
      if (trElement.querySelector('.video_completed, .text-success, .label-success, .badge-success, .success, [src*="completion-auto-y"], [src*="completion-manual-y"]')) {
        return true;
      }
    }

    return false;
  },

  init() {
    if (window !== window.top) return;
    if (window.location.hostname !== 'lms.bbits.ac.kr') return;
    const path = window.location.pathname;
    const isMain = path === '/' || path === '' || path.includes('/index.php');
    if (!isMain) return;

    // 팝업 설정(bbitsCalendarToggle) 확인 (기본값: true)
    chrome.storage.local.get(['bbitsCalendarToggle'], (res) => {
      if (res.bbitsCalendarToggle === false) return;

      // 중복 삽입 방지
      if (document.querySelector('#bbits-calendar-widget')) return;

      this.mountWidgetSkeleton();
      this.loadCachedData();
    });

    // 팝업에서 실시간 온오프 토글 시 동적 반영
    if (!this._storageListenerRegistered) {
      this._storageListenerRegistered = true;
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area === 'local' && changes.bbitsCalendarToggle) {
          if (changes.bbitsCalendarToggle.newValue === false) {
            document.querySelector('#bbits-calendar-widget')?.remove();
          } else {
            if (!document.querySelector('#bbits-calendar-widget')) {
              this.mountWidgetSkeleton();
              this.loadCachedData();
            }
          }
        }
      });
    }
  },

  mountWidgetSkeleton() {
    const courseLists = document.querySelector('.course_lists');
    const target = courseLists ? courseLists.parentElement :
                   (document.querySelector('.total_course_lists') ||
                    document.querySelector('#region-main') ||
                    document.querySelector('#page-content'));

    if (!target) {
      if (!this._mountRetries) this._mountRetries = 0;
      if (this._mountRetries < 30) {
        this._mountRetries++;
        setTimeout(() => {
          if (!document.querySelector('#bbits-calendar-widget')) {
            this.mountWidgetSkeleton();
            this.loadCachedData();
          }
        }, 100);
      }
      return;
    }
    this._mountRetries = 0;

    const now = new Date();
    const defaultYear = now.getFullYear();
    const defaultMonth = now.getMonth() + 1;

    const widget = document.createElement('div');
    widget.id = 'bbits-calendar-widget';
    widget.innerHTML = `
      <!-- 1. 맨 위 상단 헤더 바 -->
      <div class="plato-cal-top-bar" id="bbits-cal-top-bar">
        <div class="plato-top-bar-left">
          <span class="plato-cal-brand-title" id="bbits-cal-brand-title" title="달력 접기/펼치기">공유대학 캘린더</span>
          <button type="button" class="plato-cal-toggle-btn" id="bbits-cal-toggle-btn" title="달력 접기" aria-label="달력 접기/펼치기">
            <svg class="plato-toggle-triangle" viewBox="0 0 24 24" width="12" height="12" fill="currentColor" aria-hidden="true">
              <path d="M12 8l6 8H6l6-8z"/>
            </svg>
          </button>
        </div>
        <div class="plato-top-bar-right">
          <button type="button" class="plato-refresh-btn" id="bbits-refresh-btn" title="일정 새로고침">
            <svg class="plato-btn-icon" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="margin-right: 5px;">
              <polyline points="23 4 23 10 17 10"></polyline>
              <polyline points="1 20 1 14 7 14"></polyline>
              <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"></path>
            </svg>
            <span id="bbits-refresh-text">새로고침</span>
          </button>
        </div>
      </div>

      <!-- 2. 접히는 전체 영역 -->
      <div class="plato-cal-collapsible-body" id="bbits-cal-collapsible-body">
        <div class="plato-cal-month-header">
          <div class="plato-cal-month-nav-container">
            <button type="button" class="plato-cal-month-nav-btn prev" id="bbits-cal-prev-btn" title="이전 달">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                <polyline points="15 18 9 12 15 6"></polyline>
              </svg>
            </button>
            <div class="plato-cal-month-title-wrap">
              <span class="plato-cal-year" id="bbits-cal-year-text">${defaultYear}년</span>
              <h2 class="plato-cal-month" id="bbits-cal-month-text">${defaultMonth}월</h2>
            </div>
            <button type="button" class="plato-cal-month-nav-btn next" id="bbits-cal-next-btn" title="다음 달">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                <polyline points="9 18 15 12 9 6"></polyline>
              </svg>
            </button>
          </div>
        </div>

        <!-- 고정 7열 대형 월간 캘린더 그리드 -->
        <div class="plato-cal-grid-card" id="bbits-cal-grid-card">
          <div class="plato-cal-weekdays">
            <span>일</span><span>월</span><span>화</span><span>수</span><span>목</span><span>금</span><span>토</span>
          </div>
          <div class="plato-large-days-grid" id="bbits-large-days-grid"></div>

          <!-- 갱신/동기화 중 상태 오버레이 -->
          <div class="plato-cal-loading-overlay" id="bbits-cal-loading-overlay">
            <div class="plato-loading-bar"></div>
            <div class="plato-loading-dots" title="일정 갱신 중">
              <span></span>
              <span></span>
              <span></span>
            </div>
          </div>
        </div>

        <!-- 클릭 시 나타나는 특정 날짜 상세 활동 패널 -->
        <div class="plato-cal-detail-panel" id="bbits-calendar-detail-panel" style="display: none;">
          <div class="plato-detail-header">
            <span class="plato-detail-title" id="bbits-detail-title-text">일정 상세</span>
            <button type="button" class="plato-detail-close-btn" id="bbits-detail-close-btn">닫기</button>
          </div>
          <div class="plato-detail-cards-grid" id="bbits-detail-cards-grid"></div>
        </div>
      </div>
    `;

    this.finishViewportRestore = prepareCalendarViewport('bbits');
    if (courseLists && courseLists.parentElement) {
      courseLists.parentElement.insertBefore(widget, courseLists);
    } else {
      target.insertBefore(widget, target.firstChild);
    }

    // 이벤트 바인딩
    document.querySelector('#bbits-refresh-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.handleManualRefresh();
    });

    document.querySelector('#bbits-cal-prev-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.prevMonth();
    });

    document.querySelector('#bbits-cal-next-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.nextMonth();
    });

    document.querySelector('#bbits-detail-close-btn')?.addEventListener('click', () => {
      this.selectedDay = null;
      document.querySelectorAll('#bbits-calendar-widget .plato-large-day-cell.selected').forEach(c => c.classList.remove('selected'));
      this.renderDetailPanel();
    });

    // 저장된 접기/펼치기 상태 복원
    chrome.storage.local.get(['bbitsCalendarCollapsed'], (res) => {
      if (res.bbitsCalendarCollapsed) {
        this.setCollapsed(true);
      }
    });

    const toggleCollapse = (e) => {
      e.stopPropagation();
      const widgetEl = document.querySelector('#bbits-calendar-widget');
      const isCurrentlyCollapsed = widgetEl?.classList.contains('collapsed');
      this.setCollapsed(!isCurrentlyCollapsed);
    };

    document.querySelector('#bbits-cal-toggle-btn')?.addEventListener('click', toggleCollapse);
    document.querySelector('#bbits-cal-brand-title')?.addEventListener('click', toggleCollapse);
  },

  setCollapsed(collapsed) {
    const widget = document.querySelector('#bbits-calendar-widget');
    const toggleBtn = document.querySelector('#bbits-cal-toggle-btn');
    if (!widget) return;

    if (collapsed) {
      widget.classList.add('collapsed');
      if (toggleBtn) toggleBtn.setAttribute('title', '달력 펼치기');
    } else {
      widget.classList.remove('collapsed');
      if (toggleBtn) toggleBtn.setAttribute('title', '달력 접기');
    }

    chrome.storage.local.set({ bbitsCalendarCollapsed: collapsed });
  },

  setLoading(isLoading) {
    const overlay = document.querySelector('#bbits-cal-loading-overlay');
    if (!overlay) return;
    if (isLoading) {
      overlay.classList.add('active');
    } else {
      overlay.classList.remove('active');
    }
  },

  async prevMonth() {
    let y = this.viewYear;
    let m = this.viewMonth - 1;
    if (m < 1) {
      m = 12;
      y--;
    }
    await this.navigateToMonth(y, m);
  },

  async nextMonth() {
    let y = this.viewYear;
    let m = this.viewMonth + 1;
    if (m > 12) {
      m = 1;
      y++;
    }
    await this.navigateToMonth(y, m);
  },

  async navigateToMonth(year, month) {
    this.viewYear = year;
    this.viewMonth = month;
    this.selectedDay = null;

    const yearEl = document.querySelector('#bbits-cal-year-text');
    if (yearEl) yearEl.innerText = `${year}년`;

    const monthEl = document.querySelector('#bbits-cal-month-text');
    if (monthEl) monthEl.innerText = `${month}월`;

    this.renderDetailPanel();

    const cacheKey = `${year}_${month}`;
    const hasCache = !!this.monthCache[cacheKey];

    if (hasCache) {
      // 1. 캐시가 있으면 지연 없이 즉시 렌더링하여 빠른 화면 전환
      this.cachedData = this.monthCache[cacheKey];
      this.render();

      // 캐시가 최근 60초 이내에 갱신되었으면 불필요한 백그라운드 재요청 생략
      const lastFetch = this.monthCacheTimestamps?.[cacheKey] || 0;
      if (Date.now() - lastFetch < 60000) {
        return;
      }
    } else {
      // 2. 캐시가 아직 없으면 해당 월의 기본 날짜 그리드를 즉시 렌더링하고 로딩 오버레이 표시
      this.renderEmptyMonthGrid(year, month);
      this.setLoading(true);
    }

    const reqId = ++this.navRequestId;

    try {
      // 백그라운드 최신 데이터 동기화 (Stale-While-Revalidate: 캐시가 있어도 최신 과제 확인)
      const data = await this.fetchMonthCalendar(year, month);
      if (reqId === this.navRequestId && data) {
        this.cachedData = data;
        this.monthCache[cacheKey] = data;
        if (!this.monthCacheTimestamps) this.monthCacheTimestamps = {};
        this.monthCacheTimestamps[cacheKey] = Date.now();

        this.render();
        chrome.storage.local.set({
          bbits_calendar_months: this.monthCache,
          bbits_calendar_month_timestamps: this.monthCacheTimestamps
        });

        // 이동한 월이 속한 학기의 나머지 월들도 백그라운드 동기화
        this.syncSemesterMonthsInBackground();
      }
    } catch (err) {
      console.error('Failed to load bbits month calendar:', err);
    } finally {
      if (reqId === this.navRequestId) {
        this.setLoading(false);
      }
    }
  },

  renderEmptyMonthGrid(year, month) {
    const totalDays = new Date(year, month, 0).getDate();
    const days = [];
    const now = new Date();
    for (let day = 1; day <= totalDays; day++) {
      const isToday = (year === now.getFullYear() && month === (now.getMonth() + 1) && day === now.getDate());
      const d = new Date(year, month - 1, day);
      const isWeekend = (d.getDay() === 0 || d.getDay() === 6);
      days.push({ day, isToday, isWeekend, events: [] });
    }
    this.cachedData = {
      curYear: year,
      curMonth: month,
      days,
      activities: [],
      dayDueActivitiesMap: {}
    };
    this.render();
  },

  loadCachedData() {
    chrome.storage.local.get(['bbits_calendar_data', 'bbits_calendar_months', 'bbits_calendar_month_timestamps'], (res) => {
      if (chrome.runtime.lastError) return;

      if (res.bbits_calendar_months) {
        this.monthCache = res.bbits_calendar_months;
      }
      if (res.bbits_calendar_month_timestamps) {
        this.monthCacheTimestamps = res.bbits_calendar_month_timestamps;
      }

      const today = new Date();
      const currentMonthKey = `${today.getFullYear()}_${today.getMonth() + 1}`;
      this.viewYear = today.getFullYear();
      this.viewMonth = today.getMonth() + 1;

      if (this.monthCache[currentMonthKey]) {
        this.cachedData = this.monthCache[currentMonthKey];
        this.render();
      } else if (res.bbits_calendar_data) {
        this.cachedData = res.bbits_calendar_data;
        this.render();
      } else {
        this.renderEmptyMonthGrid(this.viewYear, this.viewMonth);
      }

      // 페이지 접속 시 항상 백그라운드로 1회 새로고침 수행하여 최신 일정 동기화
      this.fetchAndRefreshData();
    });
  },

  handleManualRefresh() {
    // 수동 새로고침 클릭 시 강좌 상태 및 캐시 타임스탬프를 초기화하여 전체 최신화
    this.cachedStatusMap = null;
    this.cachedNameStatusMap = null;
    this.cachedCourses = null;
    this.monthCacheTimestamps = {};
    this.fetchAndRefreshData();
  },

  cleanHtmlForParsing(html) {
    if (!html) return '';
    return html
      .replace(/<script\b[\s\S]*?<\/script>/gi, '')
      .replace(/<style\b[\s\S]*?<\/style>/gi, '')
      .replace(/<svg\b[\s\S]*?<\/svg>/gi, '');
  },

  async fetchWithTimeout(url, options = {}, timeoutMs = 8000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { ...options, credentials: 'same-origin', signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  },

  async fetchAndRefreshData() {
    const btn = document.querySelector('#bbits-refresh-btn');
    if (btn) btn.disabled = true;

    const currentMonthKey = `${this.viewYear}_${this.viewMonth}`;
    if (this.monthCache[currentMonthKey]) {
      this.cachedData = this.monthCache[currentMonthKey];
    } else if (!this.cachedData || !this.cachedData.days || this.cachedData.curMonth !== this.viewMonth || this.cachedData.curYear !== this.viewYear) {
      this.renderEmptyMonthGrid(this.viewYear, this.viewMonth);
    }

    this.setLoading(true);

    try {
      const [statusMaps, calDoc] = await Promise.all([
        this.fetchCourseStatuses(),
        this.fetchCalendarDoc(this.viewYear, this.viewMonth)
      ]);

      const data = this.parseCalendarDoc(calDoc, this.viewYear, this.viewMonth, statusMaps);
      if (data && data.activities) {
        this.cachedData = data;
        this.monthCache[`${this.viewYear}_${this.viewMonth}`] = data;
        if (!this.monthCacheTimestamps) this.monthCacheTimestamps = {};
        const now = Date.now();
        this.monthCacheTimestamps[`${this.viewYear}_${this.viewMonth}`] = now;

        chrome.storage.local.set({
          bbits_calendar_data: data,
          bbits_calendar_months: this.monthCache,
          bbits_calendar_month_timestamps: this.monthCacheTimestamps,
          bbits_calendar_last_fetch: now
        });
        this.render();
      }

      // 핵심 개선: 같은 학기(1학기: 3~6월, 2학기: 9~12월 등)에 해당하는 모든 월을 백그라운드에서 일괄 동기화
      this.syncSemesterMonthsInBackground(statusMaps);
    } catch (e) {
      console.error('Failed to fetch bbits calendar data:', e);
    } finally {
      this.setLoading(false);
      if (btn) btn.disabled = false;
    }
  },

  getSemesterMonths(month) {
    if (month >= 3 && month <= 6) {
      return [3, 4, 5, 6]; // 1학기: 3월 ~ 6월
    } else if (month >= 9 && month <= 12) {
      return [9, 10, 11, 12]; // 2학기: 9월 ~ 12월
    } else if (month >= 7 && month <= 8) {
      return [7, 8]; // 여름계절/방학
    } else {
      return [1, 2]; // 겨울계절/방학
    }
  },

  async syncSemesterMonthsInBackground(statusMaps) {
    try {
      const year = this.viewYear;
      const targetMonths = this.getSemesterMonths(this.viewMonth);
      const otherMonths = targetMonths.filter(m => m !== this.viewMonth);

      const maps = statusMaps || {
        globalStatusMap: this.cachedStatusMap || {},
        nameStatusMap: this.cachedNameStatusMap || {}
      };

      await Promise.all(otherMonths.map(async (m) => {
        try {
          const cacheKey = `${year}_${m}`;
          const calDoc = await this.fetchCalendarDoc(year, m);
          const data = this.parseCalendarDoc(calDoc, year, m, maps);

          if (data && data.activities) {
            this.monthCache[cacheKey] = data;
            if (!this.monthCacheTimestamps) this.monthCacheTimestamps = {};
            this.monthCacheTimestamps[cacheKey] = Date.now();

            if (this.viewYear === year && this.viewMonth === m) {
              this.cachedData = data;
              this.render();
            }
          }
        } catch (err) {
          console.warn(`BBITS Calendar: month ${m} background sync failed:`, err);
        }
      }));

      chrome.storage.local.set({
        bbits_calendar_months: this.monthCache,
        bbits_calendar_month_timestamps: this.monthCacheTimestamps
      });
    } catch (err) {
      console.warn('BBITS Calendar: semester months background sync failed:', err);
    }
  },

  async fetchCourseStatuses() {
    let courseLinks = document.querySelectorAll('.course_box a.course_link, a[href*="/course/view.php?id="]');
    if (courseLinks.length === 0) {
      if (this.cachedCourses && this.cachedCourses.length > 0) {
        courseLinks = [];
      } else {
        try {
          const cResp = await this.fetchWithTimeout('https://lms.bbits.ac.kr/');
          if (cResp.ok) {
            const cText = await cResp.text();
            const cleanCText = this.cleanHtmlForParsing(cText);
            const cDoc = new DOMParser().parseFromString(cleanCText, 'text/html');
            courseLinks = cDoc.querySelectorAll('.course_box a.course_link, a[href*="/course/view.php?id="]');
          }
        } catch (e) {
          console.warn('Failed to fetch fallback bbits course list:', e);
        }
      }
    }

    const coursesMap = new Map();
    if (this.cachedCourses && this.cachedCourses.length > 0) {
      this.cachedCourses.forEach(c => coursesMap.set(c.id, c));
    }

    courseLinks.forEach(a => {
      const m = a.href.match(/id=([0-9]+)/);
      if (m) {
        const id = m[1];
        if (parseInt(id, 10) <= 1) return; // 사이트 기본 강좌 제외
        const box = a.closest('.course_box') || a.parentElement;
        const titleEl = box ? box.querySelector('.course-title h3, h3') : a.querySelector('.course-title h3, h3');
        const profEl = box ? box.querySelector('.prof') : a.querySelector('.prof');

        let rawTitle = titleEl ? titleEl.innerText : (a.innerText || a.getAttribute('title') || '');
        let rawProf = profEl ? profEl.innerText.trim() : '';

        let cleanTitle = this.cleanCourseName(rawTitle);
        let finalName = rawProf ? `${cleanTitle} (${rawProf})` : cleanTitle;
        if (finalName && !coursesMap.has(id)) {
          coursesMap.set(id, { id, name: finalName });
        }
      }
    });

    const courses = Array.from(coursesMap.values());
    this.cachedCourses = courses;

    const statusResults = await Promise.all(courses.map(async (c) => {
      const info = { courseId: c.id, courseName: c.name, items: {} };
      try {
        const [courseRes, assignRes] = await Promise.all([
          this.fetchWithTimeout(`https://lms.bbits.ac.kr/course/view.php?id=${c.id}`),
          this.fetchWithTimeout(`https://lms.bbits.ac.kr/mod/assign/index.php?id=${c.id}`)
        ]);

        if (courseRes.ok) {
          const cText = await courseRes.text();
          const cleanCText = this.cleanHtmlForParsing(cText);
          const cDoc = new DOMParser().parseFromString(cleanCText, 'text/html');

          // VOD 동영상 강의 파싱 (아직 열리지 않은 주차의 module-ID 포함)
          cDoc.querySelectorAll('li.activity.vod').forEach(li => {
            const link = li.querySelector('a[href*="/mod/vod/view.php?id="]');
            const modIdMatch = (link && link.href.match(/id=([0-9]+)/)) || li.id?.match(/module-([0-9]+)/);
            if (!modIdMatch) return;
            const modId = modIdMatch[1];
            const href = link ? link.href : `https://lms.bbits.ac.kr/mod/vod/view.php?id=${modId}`;

            const instanceEl = li.querySelector('.instancename');
            let name = '';
            if (instanceEl) {
              const clone = instanceEl.cloneNode(true);
              clone.querySelectorAll('.accesshide').forEach(el => el.remove());
              name = clone.innerText.replace(/동영상$/, '').trim();
            } else {
              name = (link ? link.innerText : '').replace(/동영상$/, '').trim();
            }

            const rawPeriod = li.querySelector('.text-ubstrap')?.innerText.trim() || '';
            let parsedPeriod = '';
            const exactPeriod = CalendarTime.parseAll(rawPeriod);
            const periodMatches = rawPeriod.match(/(\d{4})-(\d{1,2})-(\d{1,2})/g);
            let startDay = null;
            let dueDay = null;
            let dueYear = null;
            let dueMonth = null;
            let startYear = null;
            let startMonth = null;

            if (periodMatches && periodMatches.length >= 2) {
              const [sY, sM, sD] = periodMatches[0].split('-').map(Number);
              const [dY, dM, dD] = periodMatches[1].split('-').map(Number);
              startYear = sY; startMonth = sM; startDay = sD;
              dueYear = dY; dueMonth = dM; dueDay = dD;
              parsedPeriod = `${sM}월 ${sD}일 ~ ${dM}월 ${dD}일`;
            } else if (periodMatches && periodMatches.length === 1) {
              const [dY, dM, dD] = periodMatches[0].split('-').map(Number);
              dueYear = dY; dueMonth = dM; dueDay = dD;
              parsedPeriod = `${dM}월 ${dD}일 마감`;
            }
            const exactStart = exactPeriod.length > 1 ? exactPeriod[0] : null;
            const exactDue = exactPeriod.at(-1) || null;
            if (exactDue) {
              dueYear = exactDue.year; dueMonth = exactDue.month; dueDay = exactDue.day;
            }

            const progressText = li.querySelector('.modtype_video_info_progress')?.innerText.trim() || '';
            const isCompleted = li.querySelector('.video_completed') !== null || (progressText && progressText.includes('100%'));

            info.items[modId] = {
              modId,
              name,
              href,
              courseName: c.name,
              type: '강의',
              comp: 'mod_vod',
              isCompleted,
              parsedPeriod,
              startAt: exactStart?.at || null,
              startTimePrecision: exactStart?.precision || null,
              dueAt: exactDue?.at || null,
              timePrecision: exactDue?.precision || null,
              originalDueText: exactDue?.original || rawPeriod,
              startYear,
              startMonth,
              startDay,
              dueYear,
              dueMonth,
              dueDay
            };
          });
        }

        if (assignRes.ok) {
          const aText = await assignRes.text();
          const cleanAText = this.cleanHtmlForParsing(aText);
          const aDoc = new DOMParser().parseFromString(cleanAText, 'text/html');

          aDoc.querySelectorAll('table tr').forEach(tr => {
            const link = tr.querySelector('a[href*="/mod/assign/view.php?id="]');
            if (!link) return;
            const m = link.href.match(/id=([0-9]+)/);
            if (!m) return;
            const modId = m[1];

            const name = link.innerText.trim();
            const dueTd = tr.querySelector('td.c2') || tr.querySelector('td:nth-child(3)');
            const statusTd = tr.querySelector('td.c3') || tr.querySelector('td:nth-child(4)');
            const weekTd = tr.querySelector('td.c0') || tr.querySelector('td:first-child');

            const rawDue = dueTd ? dueTd.innerText.trim() : '';
            const exactDue = CalendarTime.parse(rawDue);
            const statusText = statusTd ? statusTd.innerText.trim() : tr.innerText;
            const isCompleted = this.checkIsCompleted(statusText, tr);

            let dueYear = null;
            let dueMonth = null;
            let dueDay = null;
            let startYear = null;
            let startMonth = null;
            let startDay = null;
            let parsedPeriod = '';

            const dueMatch = rawDue.match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
            if (dueMatch) {
              dueYear = parseInt(dueMatch[1], 10);
              dueMonth = parseInt(dueMatch[2], 10);
              dueDay = parseInt(dueMatch[3], 10);
              parsedPeriod = `${dueMonth}월 ${dueDay}일 마감`;
            }
            if (exactDue) {
              dueYear = exactDue.year; dueMonth = exactDue.month; dueDay = exactDue.day;
            }

            const weekText = weekTd ? weekTd.innerText.trim() : '';
            const weekMatch = weekText.match(/(\d{1,2})월\s*(\d{1,2})일\s*[-~]\s*(\d{1,2})월\s*(\d{1,2})일/);
            if (weekMatch) {
              startMonth = parseInt(weekMatch[1], 10);
              startDay = parseInt(weekMatch[2], 10);
              const endM = parseInt(weekMatch[3], 10);
              const endD = parseInt(weekMatch[4], 10);
              parsedPeriod = `${startMonth}월 ${startDay}일 ~ ${dueMonth || endM}월 ${dueDay || endD}일`;
            }

            info.items[modId] = {
              modId,
              name,
              href: link.href,
              courseName: c.name,
              type: '과제',
              comp: 'mod_assign',
              isCompleted,
              parsedPeriod,
              dueAt: exactDue?.at || null,
              timePrecision: exactDue?.precision || null,
              originalDueText: rawDue,
              startYear,
              startMonth,
              startDay,
              dueYear,
              dueMonth,
              dueDay
            };
          });
        }
      } catch (err) {
        console.warn('BBITS Calendar: course status fetch error for', c.id, err);
      }
      return info;
    }));

    const globalStatusMap = {};
    const nameStatusMap = {};
    statusResults.forEach(sr => {
      Object.assign(globalStatusMap, sr.items);
      Object.values(sr.items).forEach(item => {
        if (item.name) {
          const cleanName = item.name.replace(/\s+/g, '');
          nameStatusMap[`${sr.courseName}_${cleanName}`] = item;
        }
      });
    });

    this.cachedStatusMap = globalStatusMap;
    this.cachedNameStatusMap = nameStatusMap;
    return { globalStatusMap, nameStatusMap };
  },

  async fetchCalendarDoc(year, month) {
    const timestamp = Math.floor(new Date(year, month - 1, 1, 12, 0, 0).getTime() / 1000);
    const calResp = await this.fetchWithTimeout(`https://lms.bbits.ac.kr/calendar/view.php?view=month&time=${timestamp}`);
    const calText = await calResp.text();

    if (calResp.redirected && calResp.url.includes('/login/')) {
      throw new Error('Session expired: redirected to login');
    }
    const cleanHtml = this.cleanHtmlForParsing(calText);
    return new DOMParser().parseFromString(cleanHtml, 'text/html');
  },

  async fetchMonthCalendar(year, month, forceStatusFetch = false) {
    let statusMaps = {
      globalStatusMap: this.cachedStatusMap || {},
      nameStatusMap: this.cachedNameStatusMap || {}
    };

    if (forceStatusFetch || !this.cachedStatusMap) {
      statusMaps = await this.fetchCourseStatuses();
    }

    const calDoc = await this.fetchCalendarDoc(year, month);
    return this.parseCalendarDoc(calDoc, year, month, statusMaps);
  },

  parseCalendarDoc(calDoc, curYear, curMonth, statusMaps) {
    const globalStatusMap = statusMaps?.globalStatusMap || this.cachedStatusMap || {};
    const nameStatusMap = statusMaps?.nameStatusMap || this.cachedNameStatusMap || {};
    const totalDays = new Date(curYear, curMonth, 0).getDate();
    const dayCells = calDoc.querySelectorAll('td.day');

    const uniqueMap = new Map();
    const now = new Date();

    // 1. 강좌 활동 현황(VOD 강의, 과제) 중 해당 월에 마감인 항목을 마감일(dueDay) 기준으로 우선 등록
    if (globalStatusMap) {
      Object.values(globalStatusMap).forEach(item => {
        let itemDueYear = item.dueYear || curYear;
        let itemDueMonth = item.dueMonth;
        let itemDueDay = item.dueDay;
        let itemStartDay = item.startDay;

        if (!itemDueMonth && item.parsedPeriod) {
          const matches = [...item.parsedPeriod.matchAll(/(\d{1,2})월\s*(\d{1,2})일/g)];
          if (matches.length > 0) {
            const lastMatch = matches[matches.length - 1];
            itemDueMonth = parseInt(lastMatch[1], 10);
            itemDueDay = parseInt(lastMatch[2], 10);
            if (matches.length >= 2) {
              itemStartDay = parseInt(matches[0][2], 10);
            }
          }
        }

        if (itemDueYear === curYear && itemDueMonth === curMonth && itemDueDay >= 1 && itemDueDay <= totalDays) {
          const key = `${item.courseName}_mod_${item.modId}`;
          if (!uniqueMap.has(key)) {
            uniqueMap.set(key, {
              day: itemDueDay,
              startDay: itemStartDay || itemDueDay,
              dueDay: itemDueDay,
              modId: item.modId,
              type: item.type || (item.name.includes('과제') ? '과제' : '강의'),
              title: item.name,
              href: item.href || '',
              isCompleted: item.isCompleted,
              courseName: item.courseName,
              parsedPeriod: item.parsedPeriod,
              startAt: item.startAt || null,
              startTimePrecision: item.startTimePrecision || null,
              dueAt: item.dueAt || null,
              timePrecision: item.timePrecision || null,
              originalDueText: item.originalDueText || ''
            });
          }
        }
      });
    }

    const days = [];

    // 2. Moodle 캘린더 문서(calDoc) 파싱: 일반 학사 일정 보충 및 시작일 알림 필터링
    if (dayCells.length > 0) {
      dayCells.forEach(td => {
        if (td.classList.contains('othermonth') || td.classList.contains('noday')) return;
        const dayDiv = td.querySelector('.day');
        const dayText = dayDiv ? dayDiv.innerText.replace(/[^0-9]/g, '') : '';
        const day = dayText ? parseInt(dayText, 10) : null;
        if (!day || day < 1 || day > totalDays) return;

        const isToday = (curYear === now.getFullYear() && curMonth === (now.getMonth() + 1) && day === now.getDate());
        const dObj = new Date(curYear, curMonth - 1, day);
        const isWeekend = (dObj.getDay() === 0 || dObj.getDay() === 6);

        td.querySelectorAll('ul.events-new li.calendar_event_course a, li[data-region="event-item"] a, ul.events-new li a').forEach(a => {
          const href = a.href || '';
          let title = a.getAttribute('title') || a.innerText || '';
          title = title.replace(/&nbsp;/g, ' ').replace(/기한$/, '').trim();

          // 시작일 알림("N주차 N차시 강의 동영상", "강의 열람", "강의 개시") 필터링 (마감일에만 표시)
          if (/주차.*강의.*동영상|강의\s*열람|강의\s*개시/.test(title)) return;

          // 이미 globalStatusMap 또는 nameStatusMap에 존재하는 활동은 마감일에 이미 등록되어 있으므로 시작일 제외
          const cleanT = title.replace(/\s+/g, '');
          const matchedKey = Object.keys(nameStatusMap).find(k => k.endsWith(`_${cleanT}`));
          if (matchedKey) return;

          const modIdMatch = href.match(/id=([0-9]+)/);
          const modId = (!href.includes('/calendar/view.php') && modIdMatch) ? modIdMatch[1] : '';
          if (modId && globalStatusMap[modId]) return;

          // 강의나 과제 성격의 강좌 이벤트는 시작일 날짜 셀에 등록하지 않음
          if (title.includes('강의') || title.includes('동영상') || title.includes('과제') || title.includes('차시')) {
            return;
          }

          // 일반 학사/공지 일정만 해당 일자에 등록
          const key = `cal_event_${day}_${cleanT}`;
          if (!uniqueMap.has(key)) {
            uniqueMap.set(key, {
              day,
              startDay: day,
              dueDay: day,
              modId: '',
              type: '활동',
              title,
              href,
              isCompleted: false,
              courseName: '공유대학',
              parsedPeriod: `${curMonth}월 ${day}일`
            });
          }
        });

        days.push({
          day,
          isToday,
          isWeekend,
          events: []
        });
      });
    }

    if (days.length === 0) {
      for (let day = 1; day <= totalDays; day++) {
        const isToday = (curYear === now.getFullYear() && curMonth === (now.getMonth() + 1) && day === now.getDate());
        const dObj = new Date(curYear, curMonth - 1, day);
        const isWeekend = (dObj.getDay() === 0 || dObj.getDay() === 6);
        days.push({ day, isToday, isWeekend, events: [] });
      }
    }

    days.sort((a, b) => a.day - b.day);

    const uniqueActivities = Array.from(uniqueMap.values());
    uniqueActivities.forEach(item => CalendarTime.applyStatus(item, curYear, curMonth));

    const dayDueActivitiesMap = {};
    uniqueActivities.forEach(act => {
      if (!dayDueActivitiesMap[act.dueDay]) {
        dayDueActivitiesMap[act.dueDay] = [];
      }
      dayDueActivitiesMap[act.dueDay].push(act);
    });

    // 빨간색 미완료(pending) 일정을 최우선으로, 그 다음 기한 지남(passed), 완료(done) 순으로 정렬
    Object.keys(dayDueActivitiesMap).forEach(day => {
      dayDueActivitiesMap[day].sort(CalendarTime.compare);
    });

    // 각 일자별 이벤트 목록을 마감일 기준 활동 목록으로 할당 (시작일 표시 원천 제거)
    days.forEach(dObj => {
      dObj.events = dayDueActivitiesMap[dObj.day] || [];
    });

    uniqueActivities.sort(CalendarTime.compare);

    return {
      curYear,
      curMonth,
      days,
      activities: uniqueActivities,
      dayDueActivitiesMap
    };
  },

  render() {
    if (!this.cachedData) return;
    ensureMonthGridData(this.cachedData, this.viewYear, this.viewMonth);
    if (typeof CalendarTime !== 'undefined') CalendarTime.refreshData(this.cachedData);
    const { curYear, curMonth, days } = this.cachedData;

    const yearEl = document.querySelector('#bbits-cal-year-text');
    if (yearEl) yearEl.innerText = `${curYear}년`;

    const monthEl = document.querySelector('#bbits-cal-month-text');
    if (monthEl) monthEl.innerText = `${curMonth}월`;

    this.renderLargeDaysGrid(days, curYear, curMonth);
    this.renderDetailPanel();
    this.finishViewportRestore?.();
    this.finishViewportRestore = null;
  },

  renderLargeDaysGrid(days, curYear, curMonth) {
    const grid = document.querySelector('#bbits-large-days-grid');
    if (!grid) return;
    grid.innerHTML = '';

    const dayDueMap = this.cachedData?.dayDueActivitiesMap || {};

    const firstDay = days[0];
    if (firstDay && firstDay.day === 1) {
      const d = new Date(curYear, curMonth - 1, 1);
      const startDayOfWeek = d.getDay();
      for (let i = 0; i < startDayOfWeek; i++) {
        const empty = document.createElement('div');
        empty.className = 'plato-large-day-cell empty';
        grid.appendChild(empty);
      }
    }

    const now = new Date();

    days.forEach((d) => {
      const cell = document.createElement('div');
      cell.className = 'plato-large-day-cell';

      const isToday = (curYear === now.getFullYear() && curMonth === (now.getMonth() + 1) && d.day === now.getDate());
      if (isToday) cell.classList.add('today');
      if (this.selectedDay === d.day) cell.classList.add('selected');

      const todayMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
      const cellMidnight = new Date(curYear, curMonth - 1, d.day).getTime();
      const isPast = cellMidnight < todayMidnight;
      if (isPast) cell.classList.add('is-past');

      const dayOfWeek = new Date(curYear, curMonth - 1, d.day).getDay();
      if (dayOfWeek === 0) cell.classList.add('weekend-sun');
      if (dayOfWeek === 6) cell.classList.add('weekend-sat');

      const rawDueActs = dayDueMap[d.day] || [];
      // 빨간색 미완료(pending) 일정을 최우선으로, 그 다음 기한 지남(passed), 완료(done) 순으로 정렬
      const dueActs = rawDueActs.slice().sort((a, b) => {
        const rank = { pending: 1, passed: 2, done: 3 };
        const rA = rank[a.statusType] || 99;
        const rB = rank[b.statusType] || 99;
        if (rA !== rB) return rA - rB;
        const typeRank = { '과제': 1, '퀴즈': 2, '강의': 3, '활동': 4 };
        const tA = typeRank[a.type] || 5;
        const tB = typeRank[b.type] || 5;
        if (tA !== tB) return tA - tB;
        return (a.title || '').localeCompare(b.title || '');
      });

      const pendingCount = dueActs.filter(a => a.statusType === 'pending').length;
      const doneCount = dueActs.filter(a => a.statusType === 'done').length;
      const passedCount = dueActs.filter(a => a.statusType === 'passed').length;

      // 상태별 셀 하이라이트 (지난 날짜는 무조건 회색 처리하므로 액센트 바 제외)
      if (!isPast) {
        if (pendingCount > 0) {
          cell.classList.add('has-pending');
        } else if (doneCount > 0 && passedCount === 0) {
          cell.classList.add('all-done');
        }
      }

      // 상단 행: 일자 숫자 + 직관적인 큰 색상 뱃지 (지난 날짜는 무조건 회색 뱃지)
      let countBadgeHtml = '';
      if (isPast) {
        if (dueActs.length > 0) {
          countBadgeHtml = `<span class="plato-day-badge badge-passed">${dueActs.length}</span>`;
        }
      } else {
        if (pendingCount > 0) {
          countBadgeHtml = `<span class="plato-day-badge badge-pending">${pendingCount}</span>`;
        } else if (doneCount > 0) {
          countBadgeHtml = `<span class="plato-day-badge badge-done"><svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round" style="display:inline-block;vertical-align:middle;"><polyline points="20 6 9 17 4 12"></polyline></svg></span>`;
        } else if (passedCount > 0) {
          countBadgeHtml = `<span class="plato-day-badge badge-passed">${passedCount}</span>`;
        }
      }

      // 셀 내부 칩들 (미완료 빨간색 일정 우선 노출)
      let chipsHtml = '';
      if (dueActs.length > 0) {
        // 미완료(pending) 일정이 우선적으로 다 노출되도록 표시 개수 동적 결정:
        // - 전체 일정이 3개 이하이면 3개 모두 표시 (+1 뱃지 대신 실제 일정 노출)
        // - 미완료 일정이 3개 이상이면 미완료 일정을 3개까지 우선 노출
        // - 그 외 기본 2개 노출 + 남은 개수 뱃지(+N)
        let maxDisplay = 2;
        if (dueActs.length <= 3) {
          maxDisplay = dueActs.length;
        } else if (pendingCount >= 3) {
          maxDisplay = 3;
        } else {
          maxDisplay = 2;
        }

        const visibleActs = dueActs.slice(0, maxDisplay);
        const remainCount = dueActs.length - maxDisplay;

        const chipsList = visibleActs.map(act => {
          const chipClass = isPast ? 'chip-passed' : `chip-${act.statusType}`;
          return `
            <span class="plato-event-chip ${chipClass}" title="[${act.courseName}] ${act.title}">
              ${act.title}
            </span>
          `;
        }).join('');

        const moreBadge = remainCount > 0 ? `<div class="plato-more-chips-badge">+${remainCount}</div>` : '';
        chipsHtml = `<div class="plato-day-events-container">${chipsList}${moreBadge}</div>`;
      } else {
        chipsHtml = `<div class="plato-day-events-container"></div>`;
      }

      const dayTooltip = isToday ? `오늘 (${d.day}일)` : `${d.day}일`;
      cell.innerHTML = `
        <div class="plato-day-top-row">
          <span class="plato-day-num" title="${dayTooltip}">${d.day}</span>
          ${countBadgeHtml}
        </div>
        ${chipsHtml}
      `;

      cell.addEventListener('click', () => {
        if (this.selectedDay === d.day) {
          this.selectedDay = null;
          cell.classList.remove('selected');
        } else {
          document.querySelectorAll('#bbits-calendar-widget .plato-large-day-cell.selected').forEach(c => c.classList.remove('selected'));
          this.selectedDay = d.day;
          cell.classList.add('selected');
        }
        this.renderDetailPanel();

        const detailPanel = document.querySelector('#bbits-calendar-detail-panel');
        if (detailPanel && this.selectedDay !== null) {
          detailPanel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
      });

      grid.appendChild(cell);
    });
  },

  renderDetailPanel() {
    const panel = document.querySelector('#bbits-calendar-detail-panel');
    const grid = document.querySelector('#bbits-detail-cards-grid');
    const titleText = document.querySelector('#bbits-detail-title-text');
    const closeBtn = document.querySelector('#bbits-detail-close-btn');
    if (!panel || !grid) return;

    if (this.selectedDay === null) {
      panel.style.display = 'none';
      grid.innerHTML = '';
      return;
    }

    panel.style.display = 'block';

    if (!this.cachedData) return;

    const rawItems = (this.cachedData.activities || []).filter(a => a.dueDay === this.selectedDay);
    const items = rawItems.slice().sort(compareCachedActivity);
    const curYear = this.cachedData.curYear;
    const curMonth = this.cachedData.curMonth;
    const d = new Date(curYear, curMonth - 1, this.selectedDay);
    const dayName = this.WEEKDAYS_KO[d.getDay()] || '';

    if (titleText) {
      titleText.innerText = `${curMonth}월 ${this.selectedDay}일(${dayName}) 마감 일정 (${items.length})`;
    }
    if (closeBtn) {
      closeBtn.innerText = '닫기';
      closeBtn.style.display = 'inline-block';
    }

    if (items.length === 0) {
      grid.innerHTML = `
        <div class="plato-tasks-empty">
          <span>${this.selectedDay}일에 예정된 마감 일정이 없습니다.</span>
        </div>
      `;
      return;
    }

    grid.innerHTML = items.map(item => {
      const cardClass = `card-${item.statusType}`;
      const badgeClass = `badge-${item.statusType}`;
      return `
        <a href="${item.href}" class="plato-task-card ${cardClass}" target="_blank" rel="noopener noreferrer">
          <div class="plato-task-card-header">
            <span class="plato-task-course">[${item.type}] ${item.courseName}</span>
            <span class="plato-task-status-badge ${badgeClass}">${item.statusLabel}</span>
          </div>
          <span class="plato-task-name" title="${item.title}">${item.title}</span>
          <div class="plato-task-meta">
            <span class="plato-task-period">${item.periodText}</span>
            ${!item.isCompleted && item.dDayText ? `<span class="plato-task-dday dday-${item.statusType}">${item.dDayText}</span>` : ''}
          </div>
        </a>
      `;
    }).join('');
  }
};

const PLATO_COURSE_URL = 'https://plato.pusan.ac.kr/local/ubion/allcourse/regular/index.php';
const PLATO_LOGIN_INTENT_KEY = 'plato_login_intent';
const PLATO_LOGIN_MAX_AGE_MS = 5 * 60 * 1000;
const safePlatoTarget = (raw) => {
  if (!raw) return null;
  try {
    const target = new URL(raw, window.location.href);
    if (target.protocol !== 'https:' || target.hostname !== 'plato.pusan.ac.kr' ||
        target.username || target.password || target.port ||
        /^\/(?:login(?:\/|\.php|$)|auth\/|sso\/)/i.test(target.pathname)) return null;
    if ([...target.searchParams.keys(), ...new URLSearchParams(target.hash.slice(1)).keys()]
      .some(key => /^(?:sesskey|token|access_token|id_token|password|ticket|samlresponse|code)$/i.test(key))) return null;
    return target.href;
  } catch (_) {
    return null;
  }
};
const getPlatoLoginIntent = () => {
  try {
    const intent = JSON.parse(sessionStorage.getItem(PLATO_LOGIN_INTENT_KEY) || 'null');
    const url = safePlatoTarget(intent?.url);
    if (url && Number.isFinite(intent.createdAt) && Date.now() - intent.createdAt >= 0 &&
        Date.now() - intent.createdAt <= PLATO_LOGIN_MAX_AGE_MS &&
        ['click', 'session', 'direct'].includes(intent.reason)) return { ...intent, url };
  } catch (_) {}
  sessionStorage.removeItem(PLATO_LOGIN_INTENT_KEY);
  return null;
};
const rememberPlatoLoginIntent = (raw, reason) => {
  const url = safePlatoTarget(raw);
  if (!url) return null;
  const current = getPlatoLoginIntent();
  const priority = { click: 3, direct: 2, session: 1 };
  if (current && priority[current.reason] > priority[reason]) return current.url;
  const intent = { url, reason, createdAt: Date.now() };
  sessionStorage.setItem(PLATO_LOGIN_INTENT_KEY, JSON.stringify(intent));
  window.__platoNavigation?.remember(url, reason);
  return url;
};
const clearPlatoLoginAttempt = () => {
  sessionStorage.removeItem('plato_auto_login_pending');
  sessionStorage.removeItem(PLATO_LOGIN_INTENT_KEY);
  window.__platoNavigation?.complete(window.location.href);
};
const isSamePlatoPage = (first, second) => {
  const a = new URL(first);
  const b = new URL(second);
  return a.origin === b.origin && a.pathname === b.pathname && a.search === b.search && a.hash === b.hash;
};
const markPlatoAutoLogin = () => {
  sessionStorage.setItem('plato_auto_login_pending', String(Date.now()));
  window.__platoNavigation?.mark();
};
const hasRecentPlatoAutoLogin = () => {
  const started = Number(sessionStorage.getItem('plato_auto_login_pending'));
  if (!started) return false;
  if (Date.now() - started < 0 || Date.now() - started > PLATO_LOGIN_MAX_AGE_MS) {
    clearPlatoLoginAttempt();
    return false;
  }
  return true;
};

// 플라토 홈 유지 여부 판별 (모든 PLATO 페이지에서 실제 홈 메뉴를 클릭한 1회성 진입)
// 홈에서 새로고침(F5)을 하거나 다른 경로로 진입 시에는 무조건 교과과정 페이지로 이동
let allowPlatoHomeThisPage = window.__platoNavigation?.allowHome === true;
if (window.location.hostname.includes("plato.pusan.ac.kr")) {
  const isHomePath = window.location.pathname === "/" || 
                     window.location.pathname === "/index.php" || 
                     window.location.pathname === "";
  if (isHomePath) {
    const isReload = (() => {
      try {
        const navEntries = window.performance?.getEntriesByType?.('navigation');
        if (navEntries && navEntries.length > 0) {
          return navEntries[0].type === 'reload';
        }
        if (window.performance?.navigation) {
          return window.performance.navigation.type === 1;
        }
      } catch (e) {}
      return false;
    })();

    // 기존 저장 키를 유지하여 이미 이동 중인 탭의 의도도 보존한다.
    const fromCourseClick = sessionStorage.getItem('plato_home_clicked_from_course') === '1';
    sessionStorage.removeItem('plato_home_clicked_from_course');

    // 새로고침이 아닌 실제 홈 메뉴 클릭의 최초 1회 뷰만 홈 유지
    if (fromCourseClick && !isReload) {
      allowPlatoHomeThisPage = true;
    }
  }
}

// MAIN-world acknowledgement means the official function was invoked, not that
// authentication succeeded. Missing/late site scripts remain retryable.
function runPnuFunction(type) {
  let invoked = false;
  const receive = event => { invoked = event.detail === `${type}:invoked`; };
  window.addEventListener('PNU_FUNC_RESULT', receive);
  try {
    window.dispatchEvent(new CustomEvent('RUN_PNU_FUNC', { detail: { type } }));
  } finally {
    window.removeEventListener('PNU_FUNC_RESULT', receive);
  }
  return invoked;
}

// Close only identified site notices. The site's button owns its backdrop,
// scroll restoration and optional persistence; never remove generic modals.
const SiteNotice = {
  retries: new WeakMap(),
  close(root, button) {
    if (!root || !button) return;
    const visible = el => el.isConnected && getComputedStyle(el).display !== 'none' &&
      getComputedStyle(el).visibility !== 'hidden' && el.getClientRects().length > 0;
    if (!visible(root)) { this.retries.delete(root); return; }
    if (!visible(button) || button.disabled || button.getAttribute('aria-disabled') === 'true') return;
    const previous = this.retries.get(root);
    if (previous?.button === button && Date.now() < previous.nextTry) return;
    const attempts = (previous?.attempts || 0) + 1;
    this.retries.set(root, {button, attempts, nextTry: Date.now() + [500, 1500, 5000, 15000, 60000][Math.min(attempts - 1, 4)]});
    try { button.click(); } catch (_) { /* Retry late or failing official handlers. */ }
    if (!visible(root)) this.retries.delete(root);
  },
  handle(site) {
    if (document.readyState === 'loading') return;
    const protectedContent = 'form, input[type="file"], input[type="password"], [role="alertdialog"], .alert_popup, .alert2_popup, .confirm_popup, .popup_layer.login';
    if (site === 'onestop') {
      document.querySelectorAll('div.notice-popup-wrap[id^="popupWrap"]').forEach(root => {
        if (![...root.classList].some(name => /^noticePopup\d/.test(name)) || root.querySelector(protectedContent)) return;
        if ([...root.querySelectorAll('input, select, textarea')].some(input => !['closeDate', 'closecChk'].includes(input.id))) return;
        this.close(root, root.querySelector('.modal-footer button.close_btn[data-dismiss="modal"]'));
      });
    } else if (site === 'bbits') {
      document.querySelectorAll('div[data-module="popupuniv"][data-idx]').forEach(root => {
        if (root.querySelector(protectedContent) || root.querySelector('input, select, textarea') || root.matches('.popup_layer.login')) return;
        this.close(root, root.querySelector('button[data-action="just_close"]'));
      });
      if (location.hostname === 'lms.bbits.ac.kr' && /^\/(?:index\.php|my\/(?:index\.php)?)?$/.test(location.pathname) &&
          typeof PlatoNotice !== 'undefined') PlatoNotice.handle(true);
    }
  }
};

const attemptLogin = () => {
  if (!chrome.runtime?.id) return;
  const navigation = window.__platoNavigation;
  if (navigation && !navigation.isReady) {
    if (!navigation.contentWaiting) {
      navigation.contentWaiting = true;
      navigation.ready.then(attemptLogin);
    }
    return;
  }
  if (navigation?.redirecting || navigation?.routing) return;
  navigation?.measure('content-attempt');
  try {
    const host = window.location.hostname;
    const href = window.location.href;
    const path = window.location.pathname;

    chrome.storage.local.get([
      "hjsId", "hjsPw", "hjsToggle", "hjsPopupClose",
      "userId", "userPw", "popupToggle", "platoPopupClose", "platoCalendarToggle",
      "bbitsId", "bbitsPw", "bbitsToggle", "bbitsPopupClose", "bbitsCalendarToggle"
    ], (data) => {
      if (!chrome.runtime?.id || chrome.runtime.lastError) return;
      navigation?.measure('content-settings-ready');
    
    if (host.includes("onestop.pusan.ac.kr") || host.includes("login.pusan.ac.kr")) {
      // A failed member lookup is a server response, not another login prompt.
      // Preserve its explanation and avoid an endless SSO round trip.
      if (host === 'onestop.pusan.ac.kr' &&
          new URL(href).searchParams.get('status') === 'fail') return;
      const errorText = document.querySelector('.alert, .loginerrors, [role="alert"]')?.textContent || '';
      if (host === 'login.pusan.ac.kr' &&
          /아이디.*비밀번호|불일치|일치하지|로그인.*실패|invalid/i.test(errorText)) return;
      if (data.hjsPopupClose) {
        SiteNotice.handle('onestop');
      }

      const pwBtn = document.querySelector('a[href*="changeNextPw"]');
      if (data.hjsPopupClose && pwBtn && !pwBtn.dataset.done) {
        if (runPnuFunction('CHANGE_PW')) pwBtn.dataset.done = "1";
        return;
      }

      if (host.includes("onestop.pusan.ac.kr")) {
        if (!data.hjsToggle) return;
        
        const loginArea = document.querySelector('#global_login');
        if (loginArea && loginArea.innerText.includes("로그아웃")) return;

        if (path.includes("/main") || path.includes("/index.do")) return;
        if (href.includes("/error/entrypoint")) {
          window.location.replace("https://onestop.pusan.ac.kr/login");
          return;
        }
        
        if (loginArea && !loginArea.dataset.done) {
          if (runPnuFunction('ONESTOP_SSO')) loginArea.dataset.done = "1";
        }
      }
    }

    if (host === "login.pusan.ac.kr") {
      if (!data.hjsToggle) return;
      const b = document.querySelector('#btnLogin');
      const u = document.querySelector('#login_id') || document.querySelector('#username');
      const p = document.querySelector('#login_pw') || document.querySelector('#password');
      if (b && u && p && !b.disabled && !b.dataset.done && data.hjsId?.trim() && data.hjsPw) {
        b.dataset.done = "1";
        u.value = data.hjsId || ""; 
        p.value = data.hjsPw || "";
        b.click();
      }
    }

    if (host.includes("bbits.ac.kr")) {
      if (data.bbitsPopupClose) {
        SiteNotice.handle('bbits');
      }

      const isBbitsLoggedIn = !!document.querySelector('[data-action*="logout"], .logout, a[href*="logout"]');
      if (isBbitsLoggedIn) {
        if (data.bbitsCalendarToggle !== false) {
          BbitsCalendar.init();
        }
        return;
      }

      if (!data.bbitsToggle) return;

      // 1. LMS 페이지 (https://lms.bbits.ac.kr/login.php 등) 로그인 처리
      const lmsUnivSelect = document.querySelector('select#univid, select[name="univid"]');
      const lmsU = document.querySelector('input#username, form.form-login input[name="username"]');
      const lmsP = document.querySelector('input#password, form.form-login input[name="password"]');
      const lmsBtn = document.querySelector('button.main_login_btn, form.form-login button[type="submit"]');

      if (lmsU && lmsP && lmsBtn && !lmsU.dataset.done) {
        lmsU.dataset.done = "1";
        if (lmsUnivSelect) {
          const opt = Array.from(lmsUnivSelect.options).find(o => o.text.includes("부산대"));
          lmsUnivSelect.value = opt ? opt.value : "C1";
          lmsUnivSelect.dispatchEvent(new Event('change', { bubbles: true }));
        }
        lmsU.value = data.bbitsId || "";
        lmsU.dispatchEvent(new Event('input', { bubbles: true }));
        lmsU.dispatchEvent(new Event('change', { bubbles: true }));

        lmsP.value = data.bbitsPw || "";
        lmsP.dispatchEvent(new Event('input', { bubbles: true }));
        lmsP.dispatchEvent(new Event('change', { bubbles: true }));

        setTimeout(() => {
          lmsBtn.click();
        }, 50);
        return;
      }

      // 2. 통합 포털 (https://www.bbits.ac.kr) 모달 로그인 처리
      const loginModalBtn = document.querySelector('[data-action="coursemos_widgets_unifiedloginbar_templets_default_login2_login"]');
      const loginLayer = document.querySelector('.popup_layer.login');
      if (loginModalBtn && (!loginLayer || loginLayer.style.display === 'none')) {
        loginModalBtn.click();
        return;
      }
      const u = document.querySelector('input[name="userid"]');
      const p = document.querySelector('input[name="password"]');
      const b = document.querySelector('[data-action="coursemos_widgets_loginbar_templets_default_login_login"]');
      const univ = document.querySelector('.login_box[data-name="university"] li[data-value="1"]');
      if (u && p && b && !u.dataset.done) {
        u.dataset.done = "1";
        if (univ) univ.click();
        u.value = data.bbitsId || "";
        p.value = data.bbitsPw || "";
        b.click();
      }
    }

    const isPlato = host === "plato.pusan.ac.kr";
    const isDevPlato = host === "dev-plato.pusan.ac.kr" || host === "dev-plato.ac.kr" || host.includes("dev-plato");

    if (isPlato || isDevPlato) {
      // Notice processing is independent of authentication and never delays a redirect.
      const handleHomeNotice = () => {
        if (isPlato && (path === '/' || path === '/index.php' || path === '') && data.platoPopupClose) PlatoNotice.handle(true);
      };
      if (!data.popupToggle) { handleHomeNotice(); return; }

      // iframe 내부에서는 최상위 페이지의 로그인을 방해하지 않도록 중단
      if (window !== window.top) return;

      // 2. Moodle 로그인 후 중간 "리다이랙트" 안내 화면 자동 통과
      if (document.title.includes("리다이랙트") || document.querySelector('#region-main h1')?.innerText.includes("리다이랙트")) {
        const continueLink = document.querySelector('#region-main a[href*="plato.pusan.ac.kr"], #region-main a[href*="dev-plato"]');
        if (continueLink) {
          if (isPlato) {
            const next = new URL(continueLink.href, href);
            if (next.origin !== 'https://plato.pusan.ac.kr' || next.username || next.password) return;
          }
          continueLink.click();
          return;
        }
      }

      // 3. 로그인 여부 판단
      const hasUserIndicator = document.body.classList.contains('loggedin') ||
                               !!document.querySelector('.logout, a[href*="/login/logout.php"], a[href*="logout.php"], .usermenu, .userpicture, .userbutton');
      const hasNotLoggedInClass = document.body.classList.contains('notloggedin');
      const loginBtnOnPage = document.querySelector('.usermenu a[href*="login"], header a[href*="login"], .login-btn, .btn-login, #loginbtn');

      const isLoggedIn = hasUserIndicator && !hasNotLoggedInClass;
      const isNotLoggedIn = hasNotLoggedInClass || (!hasUserIndicator && !!loginBtnOnPage);

      // 4. 세션 만료 다이얼로그/모달 감지 및 자동 재로그인 처리
      if (data.userId && data.userPw) {
        // A. 화면에 떠 있는 모든 활성 모달 검사
        const openModals = document.querySelectorAll('.modal.show, div[data-region="modal-container"], .moodle-dialogue, div[role="dialog"], div[role="alertdialog"]');
        for (const modal of openModals) {
          const modalText = (modal.innerText || "").trim();
          if (/활동이\s*없어\s*로그아웃|세션\s*만료|다시\s*로그인해\s*주세요|로그아웃되었습니다/i.test(modalText)) {
            if (!modal.dataset.sessionReLoginTriggered) {
              modal.dataset.sessionReLoginTriggered = "1";
              if (isPlato) rememberPlatoLoginIntent(href, 'session');

              // "다시 로그인" 버튼 우선 검색 및 클릭
              const reloginBtn = modal.querySelector('button[data-action="save"], button.btn-primary, a[href*="login"]') ||
                                 Array.from(modal.querySelectorAll('button, a')).find(el => /다시\s*로그인|재로그인/i.test(el.innerText));

              if (reloginBtn) {
                if (isPlato) {
                  markPlatoAutoLogin();
                  sessionStorage.setItem('plato_need_calendar_refresh', '1');
                }
                reloginBtn.click();
              }

              // 버튼 클릭 이벤트 후 브라우저가 이동하지 않을 경우 대비: 현재 URL을 wantsurl로 보존하여 로그인 페이지로 안전 이동
              const currentUrl = window.location.href;
              setTimeout(() => {
                if (!window.location.pathname.includes('/login/') && !window.location.pathname.includes('login.php')) {
                  if (isPlato) {
                    markPlatoAutoLogin();
                    sessionStorage.setItem('plato_need_calendar_refresh', '1');
                  }
                  const targetLoginUrl = isDevPlato
                    ? `https://${host}/login.php?wantsurl=${encodeURIComponent(currentUrl)}`
                    : `https://plato.pusan.ac.kr/login/index.php?wantsurl=${encodeURIComponent(getPlatoLoginIntent()?.url || PLATO_COURSE_URL)}`;
                  window.location.href = targetLoginUrl;
                }
              }, 500);
              return;
            }
          }
        }

        // B. 모달 래퍼와 관계없이 화면 내의 "다시 로그인" data-action="save" 버튼 직접 감지
        const directSaveBtn = Array.from(document.querySelectorAll('button[data-action="save"], button.btn-primary')).find(b => 
          /다시\s*로그인/i.test(b.innerText) && !b.dataset.sessionClicked
        );
        if (directSaveBtn) {
          directSaveBtn.dataset.sessionClicked = "1";
          if (isPlato) {
            rememberPlatoLoginIntent(href, 'session');
            markPlatoAutoLogin();
            sessionStorage.setItem('plato_need_calendar_refresh', '1');
          }
          directSaveBtn.click();
          const currentUrl = window.location.href;
          setTimeout(() => {
            if (!window.location.pathname.includes('/login/') && !window.location.pathname.includes('login.php')) {
              if (isPlato) {
                markPlatoAutoLogin();
                sessionStorage.setItem('plato_need_calendar_refresh', '1');
              }
              const targetLoginUrl = isDevPlato
                ? `https://${host}/login.php?wantsurl=${encodeURIComponent(currentUrl)}`
                : `https://plato.pusan.ac.kr/login/index.php?wantsurl=${encodeURIComponent(getPlatoLoginIntent()?.url || PLATO_COURSE_URL)}`;
              window.location.href = targetLoginUrl;
            }
          }, 500);
          return;
        }
      }

      // 5. 로그인 페이지인 경우: 자동 로그인 수행
      // 플라토 신규 UI (/login/index.php) 및 구버전/dev-plato (/login.php, /login.php?errorcode=4 등) 모두 지원
      const isLoginPage = path.includes("/login.php") ||
                          path.includes("/login/index.php") ||
                          path.includes("/login/") ||
                          href.includes("login.php");

      if (isLoginPage) {
        navigation?.measure('login-detected');
        if (isPlato && !getPlatoLoginIntent()) {
          const requested = new URL(href).searchParams.get('wantsurl');
          const formTarget = document.querySelector('input[name="wantsurl"]')?.value;
          rememberPlatoLoginIntent(safePlatoTarget(requested) || safePlatoTarget(formTarget), 'direct');
        }
        // 실제 비밀번호 불일치 오류 메시지 감지 시 무한 루프 방지 (errorcode=4 세션 만료 알림 등은 통과)
        const errText = (document.querySelector('.alert, .loginerrors, #notice, .notifyproblem')?.innerText || "").trim();
        if (/잘못된|불일치|일치하지|아이디 또는 비밀번호|invalid/i.test(errText)) {
          return;
        }

        // SSO 폼(#form-login-sso) 또는 표준 Moodle 로그인 폼(#login, form[action*="login"] 등) 검색
        const loginForm = document.querySelector('#form-login-sso') ||
                          document.querySelector('#login') ||
                          document.querySelector('.tab-pane.active form') ||
                          document.querySelector('form.tab-content-container') ||
                          document.querySelector('form[action*="login"]');

        const u = loginForm?.querySelector('#input-username, input#username, input[name="username"], #login_id') ||
                  document.querySelector('#input-username, input#username, input[name="username"], #login_id');
        const p = loginForm?.querySelector('#input-password, input#password, input[name="password"], #login_pw') ||
                  document.querySelector('#input-password, input#password, input[name="password"], #login_pw');
        const b = loginForm?.querySelector('.btn-login, #loginbtn, button[name="loginbutton"], input[name="loginbutton"], button[type="submit"], input[type="submit"]') ||
                  document.querySelector('.btn-login, #loginbtn, button[name="loginbutton"], input[name="loginbutton"], button[type="submit"], input[type="submit"]');

        const lockTarget = loginForm || u;
        if (lockTarget && !lockTarget.dataset.autoLoggingIn && u && p && b && data.userId && data.userPw) {
          lockTarget.dataset.autoLoggingIn = "1";
          u.dataset.done = "1";
          if (isPlato) {
            markPlatoAutoLogin();
            sessionStorage.setItem('plato_need_calendar_refresh', '1');
          }

          // 값 주입 및 이벤트 발생
          u.value = data.userId;
          u.dispatchEvent(new Event('input', { bubbles: true }));
          u.dispatchEvent(new Event('change', { bubbles: true }));
          u.dispatchEvent(new Event('blur', { bubbles: true }));

          p.value = data.userPw;
          p.dispatchEvent(new Event('input', { bubbles: true }));
          p.dispatchEvent(new Event('change', { bubbles: true }));
          p.dispatchEvent(new Event('blur', { bubbles: true }));

          // 단 1회 클릭으로 자연스러운 폼 제출 진행 (2차 중복 제출 방지)
          setTimeout(() => {
            if (!b.disabled) {
              navigation?.measure('login-submit');
              b.click();
            }
          }, 80);
          return;
        }
      }

      // 6. 메인 페이지나 일반 페이지에서 비로그인 상태일 때 로그인 페이지로 즉시 자동 전환
      if (!isLoggedIn && isNotLoggedIn && data.userId && data.userPw) {
        if (!isLoginPage) {
          if (!document.body.dataset.loginRedirecting) {
            document.body.dataset.loginRedirecting = "1";
            if (isPlato) {
              if (path !== '/' && path !== '/index.php') rememberPlatoLoginIntent(href, 'direct');
              markPlatoAutoLogin();
            }
            let loginUrl;
            if (isDevPlato) {
              loginUrl = `https://${host}/login.php?wantsurl=${encodeURIComponent(href)}`;
            } else {
              loginUrl = `https://plato.pusan.ac.kr/login/index.php?wantsurl=${encodeURIComponent(getPlatoLoginIntent()?.url || PLATO_COURSE_URL)}`;
            }
            window.location.href = loginUrl;
            return;
          }
        }
      }

      // 7. 로그인 완료 시: 플라토 정규 교과과정 페이지 이동 및 캘린더 초기화 (정규 플라토에만 적용)
      if (isLoggedIn) {
        sessionStorage.removeItem('plato_login_failed');

        if (isPlato) {
          if (hasRecentPlatoAutoLogin()) {
            const destination = getPlatoLoginIntent()?.url || PLATO_COURSE_URL;
            if (!isSamePlatoPage(href, destination)) {
              if (new URL(destination).pathname === '/') {
                sessionStorage.setItem('plato_home_clicked_from_course', '1');
              }
              if (navigation) {
                if (!navigation.contentRestoring) {
                  navigation.contentRestoring = true;
                  navigation.restore(destination).then(state => {
                    if (state.blocked || state.unavailable) return;
                    navigation.redirecting = true;
                    navigation.measure('redirect-request');
                    window.location.replace(destination);
                  });
                }
              } else window.location.replace(destination);
              return;
            }
            clearPlatoLoginAttempt();
            if (path === '/' || path === '/index.php') allowPlatoHomeThisPage = destination !== PLATO_COURSE_URL;
          } else {
            const intent = getPlatoLoginIntent();
            if (intent && isSamePlatoPage(href, intent.url)) {
              sessionStorage.removeItem(PLATO_LOGIN_INTENT_KEY);
              navigation?.complete(href);
            }
          }
          // 플라토 메인 홈(/ 또는 /index.php)인 경우 처리
          // PLATO 내부 페이지에서 홈 메뉴를 직접 누른 1회성 진입만 홈 유지
          const isHome = path === "/" || path === "/index.php" || path === "";
          if (isHome) {
            if (allowPlatoHomeThisPage || navigation?.allowHome) {
              handleHomeNotice();
              return;
            }
            if (data.platoCalendarToggle !== false) {
              const now = Date.now();
              const lastRedirect = parseInt(sessionStorage.getItem('plato_last_course_redirect') || '0', 10);
              if (now - lastRedirect > 1500) {
                sessionStorage.setItem('plato_last_course_redirect', now.toString());
                window.location.replace("https://plato.pusan.ac.kr/local/ubion/allcourse/regular/index.php");
                return;
              }
            }
          }

          // 교과과정 페이지인 경우 플라토 스마트 캘린더 위젯 초기화
          if (path.includes("/local/ubion/allcourse/regular/index.php") || path.includes("/local/ubion/allcourse/")) {
            PlatoCalendar.init();
          }
        }
      }
      handleHomeNotice();
    }
  });
  } catch (err) {
    // 확장 프로그램 새로고침 등으로 컨텍스트가 만료된 경우 안전 종료
    return;
  }
};

const fixVp = () => {
  const m = document.querySelector('meta[name="viewport"]');
  if (m && m.content !== "width=device-width, initial-scale=1") m.content = "width=device-width, initial-scale=1";
};

fixVp();
attemptLogin();
let t;
const observer = new MutationObserver(() => {
  clearTimeout(t);
  t = setTimeout(() => {
    if (!chrome.runtime?.id) {
      observer.disconnect();
      return;
    }
    attemptLogin();
    fixVp();
  }, 300);
});
observer.observe(document.body, { childList: true, subtree: true });

// 세션 만료 모달 및 로그인 상태 실시간 감시 (2초마다 신속 감지)
const checkInterval = setInterval(() => {
  if (!chrome.runtime?.id) {
    clearInterval(checkInterval);
    return;
  }
  attemptLogin();
}, 2000);

// Settings and lifecycle changes must not wait for a throttled background timer.
chrome.storage.onChanged?.addListener((changes, area) => {
  if (area === 'local' && ['platoPopupClose', 'hjsPopupClose', 'bbitsPopupClose'].some(key => key in changes)) attemptLogin();
});
window.addEventListener?.('pageshow', attemptLogin);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') attemptLogin();
});

// 플라토 홈 버튼 클릭 감지: PLATO 내부 어느 페이지든 실제 홈 메뉴 클릭만 기록
if (window.location.hostname.includes("plato.pusan.ac.kr")) {
  document.addEventListener('click', (e) => {
    if (window.__platoNavigation) return; // The early controller owns tab-specific click tracking.
    if (!e.isTrusted || e.defaultPrevented || e.button !== 0 ||
        e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    const link = e.target?.closest?.('a');
    if (!link) return;
    const href = link.getAttribute('href') || '';
    if (link.getAttribute('target') === '_blank' || link.hasAttribute('download') ||
        !href || href.startsWith('#')) return;
    if (window.location.hostname === 'plato.pusan.ac.kr') {
      rememberPlatoLoginIntent(href, 'click');
    }
    const isHomeHref = href === '/' ||
                       href === '/index.php' ||
                       href === 'https://plato.pusan.ac.kr/' ||
                       href === 'https://plato.pusan.ac.kr' ||
                       href === 'https://plato.pusan.ac.kr/index.php';
    const isHomeText = link.querySelector('.menuname')?.textContent?.trim() === '홈' ||
                       link.textContent?.trim() === '홈';
    const isHomeMenu = link.classList.contains('btn-channel') ||
                       link.getAttribute('role') === 'menuitem' ||
                       link.classList.contains('navbar-brand');

    if (isHomeHref && (isHomeText || isHomeMenu)) {
      sessionStorage.setItem('plato_home_clicked_from_course', '1');
    } else {
      sessionStorage.removeItem('plato_home_clicked_from_course');
    }
  }, true);
}

// 교과과정 페이지 진입 시 지연 없이 캘린더 즉시 초기화
if (window.location.hostname === "plato.pusan.ac.kr" &&
    (window.location.pathname.includes("/local/ubion/allcourse/regular/index.php") || window.location.pathname.includes("/local/ubion/allcourse/"))) {
  PlatoCalendar.init();
}

// 부산공유대학 메인 대시보드 진입 시 캘린더 즉시 초기화
if (window.location.hostname === "lms.bbits.ac.kr") {
  BbitsCalendar.init();
}
