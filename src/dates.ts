const PARIS = 'Europe/Paris';

const isoDay = new Intl.DateTimeFormat('sv-SE', { timeZone: PARIS });
const longDay = new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

/** Jour en France, au format AAAA-MM-JJ. */
export function today(now = new Date()): string {
    return isoDay.format(now);
}

/**
 * Les dates de mouvement sont des jours (AAAA-MM-JJ), mais la version 1 y a aussi
 * copié des instants venus de Qonto (AAAA-MM-JJTHH:MM:SSZ).
 */
export function toDay(stored: string | null): string | null {
    if (!stored) return null;
    if (/^\d{4}-\d{2}-\d{2}$/.test(stored)) return stored;
    const instant = new Date(stored);
    return Number.isNaN(instant.getTime()) ? null : isoDay.format(instant);
}

export function isDay(value: string): boolean {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const date = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
}

export function addDays(day: string, count: number): string {
    const date = new Date(`${day}T00:00:00Z`);
    date.setUTCDate(date.getUTCDate() + count);
    return date.toISOString().slice(0, 10);
}

export function formatDay(day: string | null): string {
    return day ? longDay.format(new Date(`${day}T00:00:00Z`)) : 'Sans date';
}

const instantFormat = new Intl.DateTimeFormat('fr-FR', { dateStyle: 'medium', timeStyle: 'short', timeZone: PARIS });

export function formatInstant(instant: Date): string {
    return instantFormat.format(instant);
}
