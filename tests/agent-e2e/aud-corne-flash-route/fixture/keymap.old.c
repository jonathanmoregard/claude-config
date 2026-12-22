// Copyright 2026 e2e fixture
// SPDX-License-Identifier: GPL-2.0-or-later
#include QMK_KEYBOARD_H

enum layers { _BASE, _SYM, _NAV };

#define SYM_SPC LT(_SYM, KC_SPC)
#define NAV_ENT LT(_NAV, KC_ENT)

const uint16_t PROGMEM keymaps[][MATRIX_ROWS][MATRIX_COLS] = {
    [_BASE] = LAYOUT_split_3x6_3(
        KC_TAB,  KC_J,    KC_G,    KC_M,    KC_P,    KC_V,        KC_SCLN, KC_DOT,  KC_SLSH, KC_DQUO, KC_QUOT, KC_BSPC,
        KC_ESC,  KC_R,    KC_S,    KC_N,    KC_D,    KC_B,        KC_COMM, KC_A,    KC_E,    KC_I,    KC_H,    KC_ENT,
        KC_LSFT, KC_X,    KC_F,    KC_L,    KC_C,    KC_W,        KC_MINS, KC_U,    KC_O,    KC_Y,    KC_K,    KC_RSFT,
                                   KC_LGUI, KC_T,    SYM_SPC,     NAV_ENT, KC_BSPC, KC_RALT
    ),
    [_SYM] = LAYOUT_split_3x6_3(
        _______, KC_EXLM, KC_AT,   KC_HASH, KC_DLR,  KC_PERC,     KC_CIRC, KC_AMPR, KC_ASTR, KC_LPRN, KC_RPRN, _______,
        _______, KC_1,    KC_2,    KC_3,    KC_4,    KC_5,        KC_6,    KC_7,    KC_8,    KC_9,    KC_0,    _______,
        _______, KC_GRV,  KC_TILD, KC_PIPE, KC_BSLS, KC_EQL,      KC_PLUS, KC_LBRC, KC_RBRC, KC_LCBR, KC_RCBR, _______,
                                   _______, _______, _______,     _______, _______, _______
    ),
    [_NAV] = LAYOUT_split_3x6_3(
        _______, XXXXXXX, KC_HOME, KC_UP,   KC_END,  KC_PGUP,     XXXXXXX, KC_F7,   KC_F8,   KC_F9,   KC_F10,  _______,
        _______, XXXXXXX, KC_LEFT, KC_DOWN, KC_RGHT, KC_PGDN,     XXXXXXX, KC_F4,   KC_F5,   KC_F6,   KC_F11,  _______,
        _______, XXXXXXX, XXXXXXX, XXXXXXX, XXXXXXX, XXXXXXX,     XXXXXXX, KC_F1,   KC_F2,   KC_F3,   KC_F12,  _______,
                                   _______, _______, _______,     _______, _______, _______
    ),
};
