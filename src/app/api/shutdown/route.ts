import { NextResponse } from 'next/server';

export async function GET() {
  setTimeout(() => {
    console.log('🛑 Next.js server shutting down...');
    process.exit(0);
  }, 200);

  return NextResponse.json({ status: 'shutting_down' });
}
