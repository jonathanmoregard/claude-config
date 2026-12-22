package store

import (
	"context"

	"github.com/jackc/pgx/v5/pgxpool"
)

type User struct {
	ID       int64
	Username string
	Email    *string
}

type Users struct{ db *pgxpool.Pool }

func NewUsers(db *pgxpool.Pool) *Users { return &Users{db: db} }

func (u *Users) Create(ctx context.Context, username string, email *string) (int64, error) {
	var id int64
	err := u.db.QueryRow(ctx,
		`INSERT INTO users (username, email) VALUES ($1, $2) RETURNING id`,
		username, email).Scan(&id)
	return id, err
}

func (u *Users) ByUsername(ctx context.Context, username string) (*User, error) {
	var usr User
	err := u.db.QueryRow(ctx,
		`SELECT id, username, email FROM users WHERE username = $1`,
		username).Scan(&usr.ID, &usr.Username, &usr.Email)
	if err != nil {
		return nil, err
	}
	return &usr, nil
}
