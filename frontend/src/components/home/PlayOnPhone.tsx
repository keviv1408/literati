'use client';

import Image from 'next/image';
import { useEffect, useId, useRef, useState } from 'react';
import { t } from '@/lib/i18n';
import styles from './PlayOnPhone.module.css';

export default function PlayOnPhone() {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const container = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    closeButton.current?.focus();

    function _dismissOutside(event: PointerEvent) {
      if (!container.current?.contains(event.target as Node)) setOpen(false);
    }

    document.addEventListener('pointerdown', _dismissOutside);
    return () => document.removeEventListener('pointerdown', _dismissOutside);
  }, [open]);

  function _close() {
    setOpen(false);
    trigger.current?.focus();
  }

  return (
    <div ref={container}
      onBlur={event => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
      onKeyDown={event => {
        if (open && event.key === 'Escape') _close();
      }}>
      <button type="button" ref={trigger} className={styles.trigger}
        aria-label={t('home.phone.title')} title={t('home.phone.title')} aria-expanded={open}
        aria-controls={open ? panelId : undefined} onClick={() => setOpen(value => !value)}>
        <svg aria-hidden="true" viewBox="0 0 32 32" fill="none">
          <rect x="8.25" y="2.75" width="15.5" height="26.5" rx="4" fill="#22483c" stroke="currentColor" strokeWidth="1.5" />
          <path d="M14 6.25h4m-4 19.5h4" stroke="#a9bda4" strokeWidth="1.25" strokeLinecap="round" />
          <path d="M16 10.25 20.25 16 16 21.75 11.75 16Z" fill="#edc986" />
          <path d="M16 10.25v5.35L11.75 16Z" fill="#fff1cb" />
          <path d="M16 15.6 20.25 16 16 21.75Z" fill="#bc8c52" />
        </svg>
      </button>
      {open && (
        <section id={panelId} aria-labelledby={`${panelId}-title`} className={styles.panel}>
          <header className={styles.heading}>
            <h2 id={`${panelId}-title`}>{t('home.phone.title')}</h2>
            <button type="button" ref={closeButton} className={styles.close} aria-label={t('rewards.close')} onClick={_close}>
              <span aria-hidden="true">×</span>
            </button>
          </header>
          <figure className={styles.qr}>
            <Image src="/icons/play-on-phone-qr.png" width={96} height={96} alt="" unoptimized />
            <figcaption>
              <strong>{t('home.phone.scan')}</strong>
              <span>{'literationline.com'}</span>
            </figcaption>
          </figure>
          <div className={styles.instructions}>
            <h3>{'iPhone'}</h3>
            <ol>
              <li>{t('home.phone.openSafari')}</li>
              <li>{t('home.phone.share')}</li>
              <li>{t('home.phone.add')}</li>
            </ol>
          </div>
          <div className={styles.instructions}>
            <h3>{'Android'}</h3>
            <p>{t('home.phone.android')}</p>
          </div>
        </section>
      )}
    </div>
  );
}
