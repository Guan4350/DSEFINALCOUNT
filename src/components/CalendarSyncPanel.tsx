import { useEffect, useState } from 'react';
import type { CalendarEvent, CalendarSyncConfig, Subject } from '../types';
import { useApp } from '../contexts/AppContext';
import { importIcalInput, loadCalendarSyncConfig, sanitizeIcalUrl, saveCalendarConfig, syncGoogleNow } from '../lib/calendarSync';
import { clearGoogleToken, connectCalendar, hasGoogleCalendarToken } from '../lib/googleCalendar';
import { Icon } from './Icons';

interface CalendarSyncPanelProps {
  uid: string | null;
  subjects: Subject[];
  syncedEvents: CalendarEvent[];
  onRefresh: () => Promise<void>;
  onGoogleAvailability: (available: boolean) => void;
}

export function CalendarSyncPanel({
  uid,
  subjects,
  syncedEvents,
  onRefresh,
  onGoogleAvailability,
}: CalendarSyncPanelProps) {
  const { showToast } = useApp();
  const [config, setConfig] = useState<CalendarSyncConfig | null>(null);
  const [busy, setBusy] = useState<'connect' | 'sync' | 'ical' | 'auto' | 'disconnect' | null>(null);
  const [icalInput, setIcalInput] = useState('');
  const [feedInput, setFeedInput] = useState('');
  const [icalProxy, setIcalProxy] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    if (!uid) {
      setConfig(null);
      onGoogleAvailability(false);
      return () => { cancelled = true; };
    }
    void loadCalendarSyncConfig(uid)
      .then((next) => {
        if (cancelled) return;
        setConfig(next);
        setIcalInput('');
        setIcalProxy(next.icalProxyUrl || '');
        onGoogleAvailability(next.googleConnected && hasGoogleCalendarToken());
      })
      .catch(() => {
        if (!cancelled) setConfig(null);
      });
    return () => { cancelled = true; };
  }, [onGoogleAvailability, uid]);

  const connect = async () => {
    if (!uid) {
      showToast('請先登入再連接 Google Calendar。', 'error');
      return;
    }
    setBusy('connect');
    setError('');
    try {
      await connectCalendar();
      const next = await saveCalendarConfig(uid, {
        googleConnected: true,
        lastError: '',
      });
      setConfig(next);
      onGoogleAvailability(true);
      showToast('Google Calendar 已授權；請按「立即同步」。', 'success');
    } catch (nextError) {
      const message = nextError instanceof Error ? nextError.message : String(nextError);
      setError(message);
      showToast(`連接失敗：${message}`, 'error');
    } finally {
      setBusy(null);
    }
  };

  const sync = async () => {
    if (!uid) return;
    if (config?.lastSyncAt && Date.now() - new Date(config.lastSyncAt).getTime() < 60_000) {
      showToast('為避免 API 超限，請最少相隔 60 秒再手動同步。', 'info');
      return;
    }
    setBusy('sync');
    setError('');
    try {
      const result = await syncGoogleNow(uid, subjects, syncedEvents);
      await onRefresh();
      const next = await loadCalendarSyncConfig(uid);
      setConfig(next);
      onGoogleAvailability(next.googleConnected && hasGoogleCalendarToken());
      showToast(
        `同步完成：拉取 ${result.pulled}、推送 ${result.pushed}、移除 ${result.removed}。`,
        'success',
      );
    } catch (nextError) {
      const message = nextError instanceof Error ? nextError.message : String(nextError);
      setError(message);
      await saveCalendarConfig(uid, { lastError: message }).catch(() => undefined);
      showToast(`同步失敗：${message}`, 'error');
    } finally {
      setBusy(null);
    }
  };

  const feedUrls = config?.icalAutoUrls?.length
    ? config.icalAutoUrls
    : config?.icalAutoUrl
      ? [config.icalAutoUrl]
      : [];
  const feedStatuses = config?.icalFeedStatuses || [];

  const addAutoFeed = async () => {
    if (!uid) {
      showToast('請先登入再新增 iCal 訂閱。', 'error');
      return;
    }
    if (!feedInput.trim()) {
      setError('請貼上公開 .ics 網址。');
      return;
    }
    setBusy('auto');
    setError('');
    try {
      const url = sanitizeIcalUrl(feedInput);
      if (feedUrls.includes(url)) {
        setError('此 iCal 網址已經在訂閱清單中。');
        return;
      }
      const nextUrls = Array.from(new Set([...feedUrls, url])).slice(-20);
      const next = await saveCalendarConfig(uid, {
        icalAutoUrls: nextUrls,
        icalAutoUrl: nextUrls[0],
        icalAutoEnabled: true,
        icalLastStatus: 'pending',
        icalLastError: '',
        icalUrls: Array.from(new Set([...(config?.icalUrls || []), url])).slice(-10),
      });
      setConfig(next);
      setFeedInput('');
      showToast(`已新增 iCal 訂閱（共 ${nextUrls.length} 個）；下一次排程會同步所有訂閱。`, 'success');
    } catch (nextError) {
      const rawMessage = nextError instanceof Error ? nextError.message : String(nextError);
      const message = rawMessage.toLowerCase().includes('permission')
        ? 'Firestore 權限不足：請重新 publish 最新 firestore.rules（calendarSyncConfig 只限本人讀寫）。'
        : rawMessage;
      setError(message);
      showToast(`新增失敗：${message}`, 'error');
    } finally {
      setBusy(null);
    }
  };

  const removeAutoFeed = async (url: string) => {
    if (!uid) return;
    setBusy('auto');
    setError('');
    try {
      const nextUrls = feedUrls.filter((item) => item !== url);
      const next = await saveCalendarConfig(uid, {
        icalAutoUrls: nextUrls,
        icalAutoUrl: nextUrls[0] || '',
        // Keep enabled for one cleanup run; the backend removes the last
        // feed's mirrored events and then sets this back to false.
        icalAutoEnabled: true,
        icalLastStatus: 'pending',
        icalLastError: '',
        icalFeedStatuses: feedStatuses.filter((item) => item.url !== url),
      });
      setConfig(next);
      showToast('已移除訂閱；下一次同步會移除該 feed 的事件。', 'info');
    } catch (nextError) {
      setError(nextError instanceof Error ? nextError.message : String(nextError));
    } finally {
      setBusy(null);
    }
  };

  const refreshStatus = async () => {
    if (!uid) return;
    try {
      const next = await loadCalendarSyncConfig(uid);
      setConfig(next);
      showToast('已重新讀取自動同步狀態。', 'success');
    } catch (nextError) {
      setError(nextError instanceof Error ? nextError.message : String(nextError));
    }
  };

  const importIcal = async () => {
    if (!uid) {
      showToast('請先登入再匯入 iCal。', 'error');
      return;
    }
    if (!icalInput.trim()) {
      setError('請貼上 .ics 網址或完整 iCalendar 內容。');
      return;
    }
    setBusy('ical');
    setError('');
    try {
      const result = await importIcalInput(icalInput, uid, subjects, icalProxy);
      await onRefresh();
      const next = await loadCalendarSyncConfig(uid);
      setConfig(next);
      showToast(
        `${result.imported} 個 iCal 事件已匯入（只讀，不會寫回 Apple）。${result.warnings[0] || ''}`,
        'success',
      );
    } catch (nextError) {
      const message = nextError instanceof Error ? nextError.message : String(nextError);
      setError(message);
      showToast(`iCal 匯入失敗：${message}`, 'error');
    } finally {
      setBusy(null);
    }
  };

  const disconnect = async () => {
    if (!uid) return;
    setBusy('disconnect');
    try {
      clearGoogleToken();
      const next = await saveCalendarConfig(uid, { googleConnected: false, lastError: '' });
      setConfig(next);
      onGoogleAvailability(false);
      showToast('已中斷 Google Calendar 授權；已匯入的事件仍保留。', 'info');
    } catch (nextError) {
      setError(nextError instanceof Error ? nextError.message : String(nextError));
    } finally {
      setBusy(null);
    }
  };

  const connected = Boolean(config?.googleConnected && hasGoogleCalendarToken());
  const syncedCount = syncedEvents.length;

  return (
    <section className="card calendar-sync-panel">
      <div className="calendar-sync-head">
        <div>
          <div className="eyebrow">Calendar sync / manual</div>
          <h2>外部日曆</h2>
          <p className="help">
            Google Calendar 雙向同步由你手動觸發；Apple iCal 由 GitHub Actions 每 60 分鐘單向自動同步。
          </p>
        </div>
        <span className={`chip ${connected ? 'chip-gold' : ''}`}>
          <Icon name={connected ? 'check' : 'sync'} size={12} />
          {connected ? 'Google 已連接' : 'Google 未連接'}
        </span>
      </div>

      <div className="calendar-sync-grid">
        <div className="calendar-sync-block">
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <strong>Google Calendar</strong>
            <span className="tiny muted">OAuth · 雙向</span>
          </div>
          <div className="help">
            {config?.lastSyncAt ? `上次同步：${new Date(config.lastSyncAt).toLocaleString('zh-HK')}` : '尚未同步。'}
            {' '}已匯入 {syncedCount} 個外部事件。
          </div>
          <div className="row" style={{ flexWrap: 'wrap' }}>
            <button type="button" className="btn btn-primary btn-sm" onClick={() => void connect()} disabled={!uid || busy !== null}>
              {busy === 'connect' ? '授權中…' : connected ? '重新授權' : '連接 Google Calendar'}
            </button>
            <button type="button" className="btn btn-sm" onClick={() => void sync()} disabled={!uid || !connected || busy !== null}>
              {busy === 'sync' ? '同步中…' : '立即同步'}
            </button>
            {connected ? (
              <button type="button" className="btn btn-sm btn-ghost" onClick={() => void disconnect()} disabled={busy !== null}>
                中斷
              </button>
            ) : null}
          </div>
        </div>

        <div className="calendar-sync-block">
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <strong>Apple iCal</strong>
            <span className="tiny muted">{feedUrls.length} 個訂閱 · 只讀</span>
          </div>
          <div className="help">
            可管理多個 iCloud / iCal <strong>公開 .ics 網址</strong>。全部都是單向只讀；GitHub Actions 每 60 分鐘同步所有訂閱。
            移除訂閱後，下一次同步會刪除該 feed 的事件。
          </div>

          <div className="ical-feed-manager">
            <div className="row" style={{ alignItems: 'stretch', flexWrap: 'wrap' }}>
              <input
                className="input"
                value={feedInput}
                onChange={(event) => setFeedInput(event.target.value)}
                placeholder="https://…/calendar.ics"
                aria-label="新增 Apple iCal 訂閱網址"
                spellCheck={false}
                style={{ flex: '1 1 150px', minWidth: 0, fontFamily: 'var(--font-mono)', fontSize: 10.5 }}
              />
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={() => void addAutoFeed()}
                disabled={!uid || busy !== null}
              >
                {busy === 'auto' ? '處理中…' : '新增訂閱'}
              </button>
            </div>

            {feedUrls.length ? (
              <div className="ical-feed-list">
                {feedUrls.map((url) => {
                  const status = feedStatuses.find((item) => item.url === url);
                  return (
                    <div className="ical-feed-row" key={url}>
                      <div className="ical-feed-main">
                        <div className="ical-feed-url">{url}</div>
                        <div className="help">
                          {status
                            ? status.lastStatus === 'ok'
                              ? `上次成功：${status.lastSyncAt ? new Date(status.lastSyncAt).toLocaleString('zh-HK') : '剛剛'} · ${status.eventCount} 個事件`
                              : `上次失敗：${status.lastError || '未知錯誤'}`
                            : '等待下一次同步'}
                        </div>
                      </div>
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost"
                        onClick={() => void removeAutoFeed(url)}
                        disabled={busy !== null}
                      >
                        移除
                      </button>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="help">尚未新增 Apple iCal 訂閱。</div>
            )}

            {config?.icalLastStatus === 'error' ? (
              <div className="notice exam">
                <Icon name="info" size={14} />
                <span>{config.icalLastError || '部分或全部 Apple iCal 同步失敗。'}</span>
              </div>
            ) : config?.icalLastStatus === 'ok' ? (
              <div className="help">
                上次同步成功 · {config.icalLastSyncAt ? new Date(config.icalLastSyncAt).toLocaleString('zh-HK') : '剛剛'} · {config.icalLastEventCount || 0} 個事件
              </div>
            ) : (
              <div className="help">等待下一次自動同步（每 60 分鐘）。</div>
            )}
          </div>

          <details className="ical-import-box">
            <summary>只匯入一次（原始碼或 URL）</summary>
            <textarea
              className="textarea"
              value={icalInput}
              onChange={(input) => setIcalInput(input.target.value)}
              placeholder={'https://…/calendar.ics\n\n或\n\nBEGIN:VCALENDAR\nVERSION:2.0\n…\nEND:VCALENDAR'}
              aria-label="iCal 網址或原始內容"
              rows={5}
              spellCheck={false}
              style={{ width: '100%', minHeight: 100, fontFamily: 'var(--font-mono)', fontSize: 11 }}
            />
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={() => void importIcal()}
              disabled={!uid || busy !== null}
            >
              {busy === 'ical' ? '匯入中…' : '只匯入一次'}
            </button>
          </details>

          <button type="button" className="btn btn-sm btn-ghost" onClick={() => void refreshStatus()} disabled={!uid}>
            重新整理狀態
          </button>
        </div>
      </div>

      {error || config?.lastError ? (
        <div className="notice exam" style={{ marginTop: 12 }}>
          <Icon name="info" size={14} />
          <span>{error || config?.lastError}</span>
        </div>
      ) : null}

      <div className="help" style={{ marginTop: 12 }}>
        日曆事件的分類標籤：<strong>DSE 考試</strong>（dse / mock / school / sba）、<strong>溫書</strong>（study）、<strong>雜事</strong>（custom）。
        Google 事件可在編輯器勾選同步；iCal 事件為唯讀鏡像。
      </div>
    </section>
  );
}
