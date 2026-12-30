/*
 * noVNC: HTML5 VNC client
 * Copyright (C) 2020 The noVNC authors
 * Licensed under MPL 2.0 (see LICENSE.txt)
 *
 * See README.md for usage and integration instructions.
 */

/*
 * HTML element utility functions
 */

export function clientToElement(x, y, elem) {
    const bounds = elem.getBoundingClientRect();
    // VM Stream v1.0.5: the stage may be CSS-rotated 90deg (portrait
    // phone, landscape desktop). getBoundingClientRect() then returns
    // the axis-aligned visual box (width/height swapped vs layout),
    // so the plain x-left/y-top math below would land touches on the
    // wrong desktop spot. Detect a quarter-turn (rect dims swapped vs
    // offset dims, direction from the ancestor transform matrix) and
    // map the client point back into unrotated element coordinates.
    if (elem.offsetWidth !== elem.offsetHeight &&
        Math.abs(bounds.width - elem.offsetHeight) < 2 &&
        Math.abs(bounds.height - elem.offsetWidth) < 2) {
        let a = 1, b = 0, node = elem;
        while (node && node !== document.body) {
            const t = getComputedStyle(node).transform;
            if (t && t !== 'none') {
                const m = new DOMMatrix(t);
                const na = a * m.a + b * m.c;
                const nb = a * m.b + b * m.d;
                a = na; b = nb;
            }
            node = node.parentElement;
        }
        // (a, b) is where the element's local +x axis points on screen:
        // (0, 1) = rotate(90deg), (0, -1) = rotate(-90deg).
        if (Math.abs(a) < 0.5 && Math.abs(b) > 0.5) {
            const dx = x - (bounds.left + bounds.width / 2);
            const dy = y - (bounds.top + bounds.height / 2);
            const w = elem.offsetWidth, h = elem.offsetHeight;
            let pos = b > 0
                ? { x: dy + w / 2, y: -dx + h / 2 }
                : { x: -dy + w / 2, y: dx + h / 2 };
            pos.x = Math.min(Math.max(pos.x, 0), w - 1);
            pos.y = Math.min(Math.max(pos.y, 0), h - 1);
            return pos;
        }
    }
    let pos = { x: 0, y: 0 };
    // Clip to target bounds
    if (x < bounds.left) {
        pos.x = 0;
    } else if (x >= bounds.right) {
        pos.x = bounds.width - 1;
    } else {
        pos.x = x - bounds.left;
    }
    if (y < bounds.top) {
        pos.y = 0;
    } else if (y >= bounds.bottom) {
        pos.y = bounds.height - 1;
    } else {
        pos.y = y - bounds.top;
    }
    return pos;
}
