import { createHash, randomInt } from 'node:crypto';
import bcrypt from 'bcryptjs';

export const MIN_PASSWORD_LENGTH = 10;

const ROUNDS = 12;

export function hashPassword(password: string): Promise<string> {
    return bcrypt.hash(password, ROUNDS);
}

// Comparé quand l'identifiant n'existe pas, pour que la réponse prenne autant de
// temps et ne révèle pas quels identifiants existent
const UNKNOWN_ACCOUNT_HASH = bcrypt.hash('compte-inexistant', ROUNDS);

export async function verifyPassword(password: string, hash: string | undefined): Promise<boolean> {
    const matches = await bcrypt.compare(password, hash ?? (await UNKNOWN_ACCOUNT_HASH));
    return matches && hash !== undefined;
}

/**
 * Empreinte gardée dans la session. Elle change avec le mot de passe, ce qui
 * déconnecte toutes les sessions ouvertes avec l'ancien.
 */
export function passwordStamp(hash: string): string {
    return createHash('sha256').update(hash).digest('base64url').slice(0, 22);
}

// Sans les caractères faciles à confondre : 0 et O, 1, l et I
const ALPHABET = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function generatePassword(): string {
    return Array.from({ length: 14 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
}
