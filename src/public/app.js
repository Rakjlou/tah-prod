// Améliorations facultatives : chaque page fonctionne aussi sans ce fichier.

for (const select of document.querySelectorAll('[data-submit-on-change]')) {
    select.addEventListener('change', () => select.form.requestSubmit());
}

// Sur un petit écran, montre l'onglet actif s'il dépasse du menu
const tab = document.querySelector('nav [aria-current]');
if (tab) tab.parentElement.scrollLeft = tab.offsetLeft - tab.parentElement.clientWidth / 2;

document.addEventListener('submit', (event) => {
    const question = event.target.dataset.confirm;
    if (question && !window.confirm(question)) return event.preventDefault();

    const { busy } = event.target.dataset;
    if (busy) {
        event.submitter.disabled = true;
        event.submitter.textContent = busy;
    }
});

// Ne propose que les catégories qui conviennent au sens choisi
for (const select of document.querySelectorAll('[data-category]')) {
    const options = [...select.options];
    const radios = select.form.querySelectorAll('[name=type]');
    const initial = select.value;
    const update = () => {
        const type = [...radios].find((radio) => radio.checked)?.value;
        const kept = options.filter(
            ({ value, dataset }) => !dataset.type || dataset.type === 'both' || dataset.type === type || value === initial
        );
        const current = select.value;
        select.replaceChildren(...kept);
        select.value = kept.some(({ value }) => value === current) ? current : '';
    };
    for (const radio of radios) radio.addEventListener('change', update);
    update();
}

// N'affiche que les champs utiles au type choisi
for (const label of document.querySelectorAll('[data-show-for]')) {
    const radios = label.closest('form').querySelectorAll('[name=kind]');
    const update = () => {
        label.hidden = ![...radios].some((radio) => radio.checked && radio.value === label.dataset.showFor);
        label.querySelector('input').required = !label.hidden;
    };
    for (const radio of radios) radio.addEventListener('change', update);
    update();
}
