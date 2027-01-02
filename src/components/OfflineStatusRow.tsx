import { useSyncExternalStore } from 'react'
import { useT } from '../i18n'
import { getOfflineStatus, requestOffline, subscribeOfflineStatus } from '../offline'
import { playTap } from '../audio'

// The parents' row for playing without internet (src/offline.ts does the work).
// Nothing is downloaded until a parent presses the button here; after that the
// row only reports, and updates arrive by themselves. Nothing here moves or blinks.
export default function OfflineStatusRow() {
  const { phase, done, total, readyAt } = useSyncExternalStore(subscribeOfflineStatus, getOfflineStatus)
  const { t, lang } = useT()
  if (phase === 'unsupported') return null

  const locale = lang === 'he' ? 'he-IL' : 'en'
  const percent = total ? (done / total) * 100 : 0
  const hint =
    phase === 'off'
      ? t('offline.hint')
      : phase === 'ready'
        ? t('offline.ready')
        : phase === 'downloading'
          ? t('offline.downloading', { done: done.toLocaleString(locale), total: total.toLocaleString(locale) })
          : phase === 'paused'
            ? t('offline.paused')
            : t('offline.starting')

  return (
    <div className="settings-row settings-row-static settings-row-stack offline-status" data-phase={phase}>
      <span className="settings-row-text">
        <span className="settings-row-label">📥 {t('offline.title')}</span>
        <span className="settings-row-hint">{hint}</span>
        {phase === 'ready' && readyAt && (
          <span className="settings-row-hint">
            {t('offline.updated', { date: new Date(readyAt).toLocaleDateString(locale, { dateStyle: 'long' }) })}
          </span>
        )}
      </span>
      {phase === 'off' && (
        <span className="settings-choice settings-choice-wide">
          <button
            className="pill pill-small"
            onClick={() => {
              playTap()
              requestOffline()
            }}
          >
            {t('offline.get')}
          </button>
        </span>
      )}
      {phase === 'downloading' && (
        <div className="offline-status-bar" aria-hidden="true">
          <div className="offline-status-fill" style={{ width: `${percent}%` }} />
        </div>
      )}
    </div>
  )
}
