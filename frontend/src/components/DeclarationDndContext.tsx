'use client';

import { DndContext, type Active, type Announcements, type DndContextProps, type Over } from '@dnd-kit/core';
import { useLanguage } from '@/hooks/useLanguage';
import { t } from '@/lib/i18n';
import { cardLabel } from '@/types/game';

function _card(active: Active) {
  return cardLabel(String(active.id).replace(/^declare-/, ''));
}

function _target(over: Over) {
  return over.id === 'unassigned-pool' ? t('declarations.drag.pool') : over.data.current?.name;
}

const announcements: Announcements = {
  onDragStart: ({ active }) => t('declarations.drag.start', { card: _card(active) }),
  onDragOver: ({ active, over }) => over
    ? t('declarations.drag.over', { card: _card(active), target: _target(over) })
    : t('declarations.drag.outside', { card: _card(active) }),
  onDragEnd: ({ active, over }) => over
    ? t('declarations.drag.drop', { card: _card(active), target: _target(over) })
    : t('declarations.drag.cancel', { card: _card(active) }),
  onDragCancel: ({ active }) => t('declarations.drag.cancel', { card: _card(active) }),
};

export default function DeclarationDndContext(props: DndContextProps) {
  useLanguage();
  return <DndContext {...props} accessibility={{
    announcements,
    screenReaderInstructions: { draggable: t('declarations.drag.instructions') },
  }} />;
}
