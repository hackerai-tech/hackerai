import { workos } from "@/app/api/workos";
import { nextTeamSeat, takeTeamSeats } from "@/lib/rate-limit";
import { ensureTeamSeat } from "../team-seat-admission";

jest.mock("@/app/api/workos", () => ({
  workos: { userManagement: { listOrganizationMemberships: jest.fn() } },
}));
jest.mock("@/lib/rate-limit", () => ({
  nextTeamSeat: jest.fn(),
  takeTeamSeats: jest.fn(),
}));

const mockNextSeat = nextTeamSeat as jest.MockedFunction<typeof nextTeamSeat>;
const mockTakeSeats = takeTeamSeats as jest.MockedFunction<
  typeof takeTeamSeats
>;
const mockMemberships = workos.userManagement
  .listOrganizationMemberships as jest.Mock;

describe("ensureTeamSeat", () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockNextSeat.mockResolvedValue({ limit: 1, remaining: 1, reset: 1 });
  });

  it("gives a current member who has no seat yet a vacant one", async () => {
    mockMemberships.mockResolvedValue({ data: [{ id: "om_1" }] });

    await ensureTeamSeat("user_new", "org_team");

    expect(mockMemberships).toHaveBeenCalledWith({
      userId: "user_new",
      organizationId: "org_team",
      statuses: ["active"],
    });
    expect(mockTakeSeats).toHaveBeenCalledWith("org_team", ["user_new"]);
  });

  it("refuses a removed member whose session still names the Team", async () => {
    mockMemberships.mockResolvedValue({ data: [] });

    await expect(ensureTeamSeat("user_gone", "org_team")).rejects.toMatchObject(
      { type: "forbidden", statusCode: 403 },
    );
    expect(mockTakeSeats).not.toHaveBeenCalled();
  });

  it("does not look up the membership of a member who has a seat", async () => {
    mockNextSeat.mockResolvedValue(null);

    await ensureTeamSeat("user_seated", "org_team");

    expect(mockMemberships).not.toHaveBeenCalled();
    expect(mockTakeSeats).not.toHaveBeenCalled();
  });
});
