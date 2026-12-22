
// Swedish vowels as home-row combos (needs COMBO_ENABLE = yes in rules.mk).
const uint16_t PROGMEM combo_aa[] = {KC_A, KC_E, COMBO_END};
const uint16_t PROGMEM combo_ae[] = {KC_A, KC_I, COMBO_END};
const uint16_t PROGMEM combo_oe[] = {KC_O, KC_U, COMBO_END};

combo_t key_combos[] = {
    COMBO(combo_aa, KC_LBRC),  // å on a Swedish host layout
    COMBO(combo_ae, KC_QUOT),  // ä
    COMBO(combo_oe, KC_SCLN),  // ö
};
