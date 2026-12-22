from dataclasses import asdict, dataclass


@dataclass
class Contact:
    id: int
    name: str
    company: str
    email: str
    starred: bool = False
    archived: bool = False

    def as_dict(self) -> dict:
        return asdict(self)


_CONTACTS = [
    Contact(1, "Ada Lindqvist", "Northwind", "ada@northwind.example"),
    Contact(2, "Bo Persson", "Contoso", "bo@contoso.example"),
    Contact(3, "Chen Wei", "Fabrikam", "chen@fabrikam.example", starred=True),
    Contact(4, "Dana Okafor", "Northwind", "dana@northwind.example"),
    Contact(5, "Elif Kaya", "Tailspin", "elif@tailspin.example"),
]


def search(q: str) -> list[Contact]:
    q = q.lower()
    return [c for c in _CONTACTS
            if not c.archived and (not q or q in c.name.lower() or q in c.company.lower())]


def archive(contact_id: int) -> None:
    for c in _CONTACTS:
        if c.id == contact_id:
            c.archived = True


def toggle_star(contact_id: int) -> bool:
    for c in _CONTACTS:
        if c.id == contact_id:
            c.starred = not c.starred
            return c.starred
    raise KeyError(contact_id)
