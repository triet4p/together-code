package fixture

import "fmt"

// Broken passes a string to %d, which govet printf rejects.
func Broken() string {
	return fmt.Sprintf("%d", "not-a-number")
}
