"""Run with the pinned Crimson Python. No window or assets are required."""

from contextlib import ExitStack
from itertools import product
import unittest

from crimson.creatures.spawn import CreatureFlags
from grim.color import RGBA
from runner import cache_sprite_colours, draw


def sprite_bytes(tint, hp, energy, life, transition, flags):
    body = draw.creature_render_tint(
        tint, max_hp=hp, energizer_timer=energy, death_timer=life, transition=transition,
    )
    colour = draw.creature_color_to_rl(body)
    shadow = draw.creature_shadow_alpha(
        tint.a, flags=flags, death_timer=life, transition=transition,
    )
    return colour.r, colour.g, colour.b, colour.a, draw.creature_color_byte(shadow)


class SpriteColours(unittest.TestCase):
    def test_match_pinned_renderer_and_release_caches(self):
        originals = (
            draw.creature_render_tint, draw.creature_color_to_rl,
            draw.creature_shadow_alpha, draw.creature_color_byte,
        )
        cases = list(product(
            (RGBA(), RGBA(0.1, 0.3, 0.7, 0.9)), (499, 500), (0, 0.5, 2),
            (16, 0, -0.5, -10), (1, 0.75), (CreatureFlags(0), CreatureFlags(4)),
        ))
        expected = [sprite_bytes(*case) for case in cases]
        with ExitStack() as stack:
            cache_sprite_colours(stack)
            for _ in range(2):
                self.assertEqual([sprite_bytes(*case) for case in cases], expected)
            for helper in originals:
                info = getattr(draw, helper.__name__).cache_info()
                self.assertGreater(info.hits, 0)
                self.assertIsNotNone(info.maxsize)
        for helper in originals:
            self.assertIs(getattr(draw, helper.__name__), helper)


if __name__ == "__main__":
    unittest.main()
