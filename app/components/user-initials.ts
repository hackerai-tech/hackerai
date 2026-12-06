type InitialsUser = {
  firstName?: string | null;
  lastName?: string | null;
  email?: string | null;
};

// Take the first code point, not the first UTF-16 unit, so emoji and astral
// characters are not split into a lone surrogate.
const firstInitial = (value?: string | null) =>
  (value ? Array.from(value)[0] : undefined)?.toUpperCase() || "";

export const getUserInitials = (user: InitialsUser) => {
  const firstName = firstInitial(user.firstName);
  const lastName = firstInitial(user.lastName);
  if (firstName && lastName) {
    return firstName + lastName;
  }
  if (firstName) {
    return firstName;
  }
  if (lastName) {
    return lastName;
  }
  return firstInitial(user.email) || "U";
};
