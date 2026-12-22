import sys

from .invoice import render
from .refunds import refund_total


def main(argv):
    if argv[:1] == ["invoice"] and len(argv) == 2:
        print(render(int(argv[1])))
    elif argv == ["refunds"]:
        print(f"Refunds this month: USD {refund_total():.2f}")
    else:
        sys.exit("usage: python3 -m shop.cli invoice ORDER_ID | refunds")


if __name__ == "__main__":
    main(sys.argv[1:])
