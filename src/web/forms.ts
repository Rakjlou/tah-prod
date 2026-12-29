import type { Request } from 'express';
import { MIN_PASSWORD_LENGTH } from '../auth/passwords.ts';

/** Champ de formulaire sous forme de texte, sans espaces autour. Vide s'il manque. */
export function field(req: Request, name: string): string {
    return rawField(req, name).trim();
}

/** Valeurs d'un champ répété dans le formulaire, dans l'ordre de la page. */
export function fieldList(req: Request, name: string): string[] {
    const value: unknown = req.body?.[name];
    const values: unknown[] = Array.isArray(value) ? value : value === undefined ? [] : [value];
    return values.map((each) => (typeof each === 'string' ? each.trim() : ''));
}

/** Pour les mots de passe, dont les espaces comptent. */
export function rawField(req: Request, name: string): string {
    const value: unknown = req.body?.[name];
    return typeof value === 'string' ? value : '';
}

export function newPasswordError(password: string): string | null {
    return password.length < MIN_PASSWORD_LENGTH
        ? `Le mot de passe doit faire ${MIN_PASSWORD_LENGTH} caractères au moins.`
        : null;
}

/** Identifiant numérique d'une adresse. Renvoie 0, qui n'existe jamais, s'il est mal formé. */
export function idParam(req: Request, name: string): number {
    const value = req.params[name];
    return typeof value === 'string' && /^[1-9]\d{0,14}$/.test(value) ? Number(value) : 0;
}
