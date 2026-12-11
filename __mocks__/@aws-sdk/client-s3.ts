const mockSend = jest.fn();

export const S3Client = jest.fn().mockImplementation((_config: any) => ({
  send: mockSend,
}));

export const PutObjectCommand = jest.fn().mockImplementation((params: any) => ({
  params,
}));

export const CopyObjectCommand = jest
  .fn()
  .mockImplementation((params: any) => ({ params }));

export class GetObjectCommand {
  constructor(_params: any) {}
}

export class DeleteObjectCommand {
  constructor(_params: any) {}
}

export class HeadObjectCommand {
  constructor(_params: any) {}
}
