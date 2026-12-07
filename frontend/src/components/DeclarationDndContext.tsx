'use client';

import { DndContext, type Active, type Announcements, type CollisionDetection, type DndContextProps, type Over } from '@dnd-kit/core';
import { useLanguage } from '@/hooks/useLanguage';
import { t } from '@/lib/i18n';
import { cardLabel } from '@/types/game';

export const declarationSeatCollision: CollisionDetection = ({ pointerCoordinates, droppableContainers, droppableRects }) => {
  if (!pointerCoordinates) return [];
  const direct = [];
  const nearby = [];
  for (const seat of droppableContainers) {
    const rect = droppableRects.get(seat.id);
    if (!rect) continue;
    const dx = Math.max(rect.left - pointerCoordinates.x, 0, pointerCoordinates.x - rect.right);
    const dy = Math.max(rect.top - pointerCoordinates.y, 0, pointerCoordinates.y - rect.bottom);
    if (dx === 0 && dy === 0) direct.push(seat);
    else if (Math.hypot(dx, dy) <= 12) nearby.push(seat);
  }
  const hits = direct.length ? direct : nearby;
  return hits.length === 1 && hits[0].data.current?.canAssign ? [{ id: hits[0].id }] : [];
};

function _card(active: Active) {
  return cardLabel(active.data.current?.cardId ?? String(active.id));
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
    screenReaderInstructions: { draggable: t(props.collisionDetection === declarationSeatCollision ? 'declarations.inlineInstructions' : 'declarations.drag.instructions') },
  }} />;
}
