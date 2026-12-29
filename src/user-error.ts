/** Erreur dont le message est destiné à la personne qui utilise le site. */
export class UserError extends Error {
    readonly status: number;

    constructor(status: number, message: string) {
        super(message);
        this.status = status;
    }
}
