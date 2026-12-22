"""Command-line entry point: `shelfmark add|list|export`."""

from __future__ import annotations

import click

from shelfmark import export, store


@click.group()
@click.option("--db", default="~/.shelfmark.sqlite", show_default=True, help="Catalogue file.")
@click.pass_context
def main(ctx: click.Context, db: str) -> None:
    ctx.obj = store.open_store(db)


@main.command()
@click.argument("isbn")
@click.option("--shelf", required=True)
@click.pass_obj
def add(st: store.Store, isbn: str, shelf: str) -> None:
    """Add a book by ISBN to a shelf."""
    try:
        st.add(store.normalize_isbn(isbn), shelf)
    except store.InvalidIsbn as exc:
        raise click.UsageError(str(exc)) from exc


@main.command(name="list")
@click.option("--shelf")
@click.pass_obj
def list_books(st: store.Store, shelf: str | None) -> None:
    """List books, optionally on one shelf."""
    for book in st.books(shelf):
        click.echo(f"{book.isbn}\t{book.shelf}")


@main.command(name="export")
@click.option("--format", "fmt", type=click.Choice(["csv", "json"]), default="csv")
@click.pass_obj
def export_cmd(st: store.Store, fmt: str) -> None:
    """Write the whole catalogue to stdout."""
    click.echo(export.render(st.books(None), fmt))
