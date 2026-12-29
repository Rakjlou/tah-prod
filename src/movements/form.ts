import type { Request } from 'express';
import { isDay, today } from '../dates.ts';
import { eurosFromCents, parseEuros } from '../money.ts';
import { field } from '../web/forms.ts';
import type { Category, Movement, MovementInput } from './movements.ts';

/** Valeurs du formulaire, telles que saisies. */
export interface MovementForm {
    type: string;
    amount: string;
    category: string;
    description: string;
    day: string;
}

export function emptyForm(): MovementForm {
    return { type: 'expense', amount: '', category: '', description: '', day: today() };
}

export function formFrom(movement: Movement): MovementForm {
    return {
        type: movement.type,
        amount: eurosFromCents(movement.cents).toFixed(2).replace('.', ','),
        category: String(movement.categoryId),
        description: movement.description,
        day: movement.day ?? ''
    };
}

export function readForm(req: Request): MovementForm {
    return {
        type: field(req, 'type'),
        amount: field(req, 'amount'),
        category: field(req, 'category'),
        description: field(req, 'description'),
        day: field(req, 'day')
    };
}

/** Renvoie le mouvement à enregistrer, ou le message à afficher si la saisie est incorrecte. */
export function parseForm(
    form: MovementForm,
    categories: readonly Category[],
    current?: Movement
): MovementInput | string {
    const { type, description, day } = form;
    if (type !== 'income' && type !== 'expense') return "Choisis s'il s'agit d'une dépense ou d'une recette.";

    const cents = parseEuros(form.amount);
    if (!cents) return 'Le montant doit être supérieur à zéro, avec deux décimales au plus. Exemple : 1234,50.';

    const category = categories.find((each) => String(each.id) === form.category);
    if (!category) return 'Choisis une catégorie.';
    // Une ancienne association sens et catégorie reste acceptée tant qu'on n'y touche pas
    const isUnchanged = current?.categoryId === category.id && current.type === type;
    if (category.type !== 'both' && category.type !== type && !isUnchanged) {
        return `La catégorie « ${category.name} » ne convient pas à une ${type === 'income' ? 'recette' : 'dépense'}.`;
    }
    if (!description) return 'Ajoute une description.';
    if (description.length > 500) return 'La description est trop longue (500 caractères au plus).';
    if (day && !isDay(day)) return "La date n'est pas valide.";

    return { type, cents, categoryId: category.id, description, day: day || null };
}
