// Wizard · the Home card tile (step 2 · Map fields).
//
// The Home specimen card, on the bench: its title, organism, tissue and modality
// are the real inputs, edited in place, so nothing here writes to the form. This
// module fills what is read from the file rather than typed: the mode beside the
// card's name. Its small picture of the tissue is drawn by WIZ_BENCH.

const WIZ_SPECIMEN = {
  render() {
    const mode = document.getElementById("map-spatial-mode");
    const text = !mode ? "" : mode.value === "2d" || mode.value === "3d" ? mode.value.toUpperCase() : "—";
    document.querySelectorAll('[data-spec-val="mode"]').forEach(el => { el.textContent = text; });
  },
};
