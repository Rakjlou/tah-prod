import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as fc from 'fast-check';
import { centsFromEuros, eurosFromCents, formatEuros, parseEuros } from '../money.ts';

const cents = fc.integer({ min: 0, max: 100_000_000_000 });

describe('Montants', () => {
    it("passe d'euros à centimes et retour sans rien perdre", () => {
        fc.assert(fc.property(cents, (value) => centsFromEuros(eurosFromCents(value)) === value));
    });

    it('relit ce que le site affiche', () => {
        fc.assert(fc.property(cents, (value) => parseEuros(formatEuros(value)) === value));
    });

    it('nettoie les erreurs de calcul en virgule flottante', () => {
        assert.equal(centsFromEuros(0.1 + 0.2), 30);
        assert.equal(centsFromEuros(108.91 - 91.95), 1696);
    });

    it('accepte les écritures courantes', () => {
        for (const [input, expected] of [
            ['12', 1200],
            ['12,5', 1250],
            ['12.05', 1205],
            [' 1 234,56 € ', 123456],
            ['1\u202f234,56\u00a0€', 123456],
            ['0', 0]
        ] as const) {
            assert.equal(parseEuros(input), expected, input);
        }
    });

    it('refuse ce qui est ambigu ou invalide', () => {
        for (const input of ['', '€', 'abc', '-5', '1,234', '1.234,56', '1e3', '12,', ',5', '0x10', 'Infinity']) {
            assert.equal(parseEuros(input), null, input);
        }
        assert.throws(() => centsFromEuros(Number.NaN), RangeError);
        assert.throws(() => eurosFromCents(0.5), RangeError);
    });
});
