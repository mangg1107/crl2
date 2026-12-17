import sys
import unittest
from pathlib import Path


WORKER_DIR = Path(__file__).resolve().parents[1] / "worker"
sys.path.insert(0, str(WORKER_DIR))

from roulette import BLACK, RED, covered_numbers, parse_standard_bet  # noqa: E402


class RouletteAliasTest(unittest.TestCase):
    def parse(self, target):
        return parse_standard_bet(f"@**ALEA** 10 / {target}")

    def test_double_zero(self):
        self.assertEqual(covered_numbers(self.parse("00번")), ["00"])
        self.assertEqual(covered_numbers(self.parse("0, 00, 36")), ["00", 0, 36])
        for invalid in ["000", "00,00", "01", "37"]:
            with self.assertRaises(ValueError):
                self.parse(invalid)

    def test_color_aliases(self):
        for alias in ("레드", "루즈", "rouge"):
            with self.subTest(alias=alias):
                self.assertEqual(covered_numbers(self.parse(alias)), sorted(RED))

        for alias in ("블랙", "느와르", "누아르", "noir"):
            with self.subTest(alias=alias):
                self.assertEqual(covered_numbers(self.parse(alias)), sorted(BLACK))

    def test_parity_aliases(self):
        for alias in ("이븐", "짝수", "짝"):
            with self.subTest(alias=alias):
                self.assertEqual(covered_numbers(self.parse(alias)), list(range(2, 37, 2)))

        for alias in ("오드", "홀수", "홀"):
            with self.subTest(alias=alias):
                self.assertEqual(covered_numbers(self.parse(alias)), list(range(1, 37, 2)))


if __name__ == "__main__":
    unittest.main()
