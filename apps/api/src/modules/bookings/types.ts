export const ACTIVE_STATUSES = [
  'PENDING_APPROVAL',
  'PENDING_CONFIRMATION',
  'CONFIRMED',
  'CHECKED_IN',
] as const;
export const PENDING_STATUSES = ['PENDING_APPROVAL', 'PENDING_CONFIRMATION'] as const;
export const CANCELLABLE_STATUSES = ['PENDING_APPROVAL', 'PENDING_CONFIRMATION', 'CONFIRMED'] as const;

export type BookingStatus =
  | 'PENDING_APPROVAL'
  | 'PENDING_CONFIRMATION'
  | 'CONFIRMED'
  | 'CHECKED_IN'
  | 'COMPLETED'
  | 'CANCELLED'
  | 'EXPIRED'
  | 'NO_SHOW'
  | 'REJECTED';

export interface BookingRow {
  id: string;
  resource_id: string;
  user_id: string;
  starts_at: Date;
  ends_at: Date;
  units: number;
  status: BookingStatus;
  booking_mode: 'EXCLUSIVE' | 'CAPACITY';
  source: string;
  purpose: string;
  expires_at: Date | null;
  confirmed_at: Date | null;
  checked_in_at: Date | null;
  no_show_at: Date | null;
  cancel_reason: string | null;
  created_at: Date;
}

export interface Actor {
  id: string;
  role: 'STUDENT' | 'FACULTY' | 'ADMIN';
}

export function toBookingDto(b: BookingRow) {
  return {
    id: b.id,
    resourceId: b.resource_id,
    userId: b.user_id,
    startsAt: b.starts_at.toISOString(),
    endsAt: b.ends_at.toISOString(),
    units: b.units,
    status: b.status,
    purpose: b.purpose,
    expiresAt: b.expires_at ? b.expires_at.toISOString() : null,
    confirmedAt: b.confirmed_at ? b.confirmed_at.toISOString() : null,
    checkedInAt: b.checked_in_at ? b.checked_in_at.toISOString() : null,
    noShowAt: b.no_show_at ? b.no_show_at.toISOString() : null,
    cancelReason: b.cancel_reason,
    createdAt: b.created_at.toISOString(),
  };
}
