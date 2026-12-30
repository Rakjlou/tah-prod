import type { Response } from 'express';
import type { Database } from '../db/database.ts';
import { accountOf, bandOf } from '../web/access.ts';
import type { DocumentStore } from './documents.ts';
import { formFrom, type MovementForm } from './form.ts';
import { canDelete, canEdit, hasFixedAmount, listCategories, listLinkedTransfers, type Movement } from './movements.ts';

/** Ce qu'affiche partials/movement-details, sur la page d'un mouvement ou sur celle de sa facture. */
export function movementDetails(
    db: Database,
    documents: DocumentStore,
    movement: Movement,
    res: Response,
    form: MovementForm = formFrom(movement),
    error: string | null = null
) {
    const { isAdmin } = accountOf(res);
    const locked = hasFixedAmount(movement);
    return {
        movement,
        form,
        error,
        // Le sens ne change plus : les catégories de l'autre sens ne servent à rien
        categories: listCategories(db).filter(
            ({ id, type }) => !locked || type === 'both' || type === movement.type || id === movement.categoryId
        ),
        documents: documents.list(movement.id),
        transfers: isAdmin ? listLinkedTransfers(db, movement.id) : [],
        locked,
        editable: canEdit(movement, isAdmin) && !bandOf(res).archived,
        deletable: canDelete(movement, isAdmin) && !bandOf(res).archived
    };
}
